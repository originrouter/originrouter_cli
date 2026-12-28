// The coding channel's model catalogue.
//
// The agent channel has a catalogue of its own: the API serves it at
// `/coding/v1/models`, and it is the only list that says what a model can do.
// It is cut to the account's tier — a free account is shown the models its
// requests would actually run on, not the whole catalogue with a downgrade
// waiting behind every entry.
//
// The console catalogue (`/ai/model`) answers a different question — what the
// account could buy — and it is not cut by tier. The agent channel reading it
// is what made the device and the App disagree: the App listed the account's
// coding models while the device named models the account's requests would
// never run, so the model the device routed to was a lie the reader could see
// through the App's own list.
//
// This is the same list the App reads, so the device and the App look at one
// list — the list the requests are answered out of.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { accessTokenFor, OAUTH_RESOURCES } from "./authContract.js";
import { ensureFreshAccessToken } from "./oauthTokenRefresher.js";
import { effortLevelsFromMetadata } from "./agentEffort.js";
import { normalizeModelContextWindow } from "../config/providerModels.js";
import { DEFAULT_ORIGINROUTER_BASE_URL } from "../config/providerRoutes.js";
import { activeAccountStateDir } from "../persistence/accounts.js";
import { atomicWriteFileSync } from "../utils/atomicFile.js";

// The catalogue is asked for a couple of times a session at most, and a
// catalogue that cannot be reached must not hold a session up.
const REQUEST_TIMEOUT_MS = 10_000;
export const CODING_MODEL_CATALOGUE_CACHE_TTL_MS = 10 * 60 * 1000;
const CODING_MODEL_CATALOGUE_CACHE_FILE = "coding-model-catalogue-cache.json";

function trimBaseUrl(value) {
  return String(value || "").replace(/\/+$/, "");
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/// The host the coding API is served from.
///
/// The coding API is its own host and its own service: the console
/// catalogue and the control plane are different hosts, and the override is
/// named for the channel so it cannot be confused with either of them.
export function codingBaseUrl(env = process.env) {
  return trimBaseUrl(
    env.ORIGINROUTER_CODING_BASE_URL
      || env.ORIGINROUTER_BASE_URL
      || DEFAULT_ORIGINROUTER_BASE_URL,
  );
}

async function signedInToken({
  stateDir,
  resource,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
}) {
  const credential = await ensureFreshAccessTokenFn({ stateDir, resource });
  const token = accessTokenFor(credential, resource)?.token;
  if (!token) {
    throw new Error("OriginRouter Cloud and remote routes require `originrouter login`.");
  }
  return token;
}

async function requestJson(fetchFn, url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response;
  try {
    response = await fetchFn(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // The status below is the useful, non-sensitive diagnostic.
  }
  if (!response.ok) {
    const message = payload?.message || payload?.error || `request failed (${response.status})`;
    throw new Error(String(message));
  }
  if (!payload || typeof payload !== "object") {
    throw new Error("OriginRouter returned an invalid JSON response.");
  }
  return payload;
}

/// The models the account's coding requests may name, and what each can do.
///
/// The answer is the OpenAI list shape the API serves, read through the lens
/// the CLI needs:
///
///   * `id` — the id a request carries, and the only id the catalogue
///     publishes for the coding channel;
///   * `origin` — the vendor that runs the model, as the reader reads it;
///   * `effortLevels` — the reasoning levels the model takes;
///   * `promotion` — the promotion the model carries now, when it carries one.
///
/// The catalogue publishes no display name for a model, so the name is the
/// id: a name the reader can recognise is the App's to draw, and inventing
/// one here would be a second answer to the same question.
export async function fetchCodingModelCatalogue({
  stateDir,
  fetchFn = globalThis.fetch,
  env = process.env,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
} = {}) {
  const token = await signedInToken({
    stateDir,
    resource: OAUTH_RESOURCES.CODING,
    ensureFreshAccessTokenFn,
  });
  const payload = await requestJson(fetchFn, `${codingBaseUrl(env)}/coding/v1/models`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  const entries = Array.isArray(payload?.data) ? payload.data : [];
  const models = [];
  const seen = new Set();
  for (const entry of entries) {
    const id = nonEmptyString(entry?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const extra = entry?.extra_properties && typeof entry.extra_properties === "object"
      ? entry.extra_properties
      : {};
    const originKey = nonEmptyString(extra.origin) || nonEmptyString(entry?.owned_by);
    const budget = extra.reasoning?.persistent_turn_budget;
    const persistentTurnBudget = Number.isInteger(budget?.budget_seconds) &&
      budget.budget_seconds > 0 && budget.budget_seconds <= 0xffffffff
      ? {
          budget_seconds: budget.budget_seconds,
          ...(Number.isInteger(budget.refresh_interval_seconds) &&
            budget.refresh_interval_seconds >= 0 && budget.refresh_interval_seconds <= 0xffffffff
            ? { refresh_interval_seconds: budget.refresh_interval_seconds }
            : {}),
        }
      : null;
    const promotion = parsePromotion(extra.promotion);
    const contextWindow = normalizeModelContextWindow(
      extra.context_window ?? entry?.context_window,
      { strict: false },
    );
    const rawMaxTokens = extra.max_tokens ?? entry?.max_tokens;
    const maxOutputTokens = Number.isInteger(rawMaxTokens) && rawMaxTokens > 0
      ? rawMaxTokens
      : null;
    models.push({
      id,
      name: nonEmptyString(entry?.name) || id,
      origin: nonEmptyString(extra.origin_name) || originKey || "OriginRouter",
      originKey,
      effortLevels: effortLevelsFromMetadata(extra),
      ...(contextWindow != null ? { contextWindow } : {}),
      ...(maxOutputTokens != null ? { maxOutputTokens } : {}),
      ...(persistentTurnBudget ? { persistentTurnBudget } : {}),
      ...(promotion ? { promotion } : {}),
    });
  }
  return models;
}

export function codingModelCatalogueCachePath(stateDir) {
  if (!stateDir) return null;
  return join(activeAccountStateDir(stateDir), CODING_MODEL_CATALOGUE_CACHE_FILE);
}

export function readCodingModelCatalogueCache(stateDir) {
  const path = codingModelCatalogueCachePath(stateDir);
  if (!path || !existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (
      !parsed
      || typeof parsed !== "object"
      || !Array.isArray(parsed.models)
      || typeof parsed.fetchedAt !== "number"
    ) {
      return null;
    }
    return {
      fetchedAt: parsed.fetchedAt,
      models: parsed.models,
    };
  } catch {
    return null;
  }
}

export function writeCodingModelCatalogueCache(stateDir, models, { now = Date.now() } = {}) {
  const path = codingModelCatalogueCachePath(stateDir);
  if (!path || !Array.isArray(models)) return false;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(
      path,
      `${JSON.stringify({ version: 1, fetchedAt: now, models })}\n`,
      { mode: 0o600 },
    );
    return true;
  } catch {
    return false;
  }
}

export async function loadCodingModelCatalogueWithCache({
  stateDir,
  fetchFn = globalThis.fetch,
  env = process.env,
  ensureFreshAccessTokenFn = ensureFreshAccessToken,
  ttlMs = CODING_MODEL_CATALOGUE_CACHE_TTL_MS,
  useCache = fetchFn === globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  const cached = useCache ? readCodingModelCatalogueCache(stateDir) : null;
  if (cached && now() - cached.fetchedAt <= ttlMs) {
    return cached.models;
  }
  try {
    const models = await fetchCodingModelCatalogue({
      stateDir,
      fetchFn,
      env,
      ensureFreshAccessTokenFn,
    });
    if (useCache) {
      writeCodingModelCatalogueCache(stateDir, models, { now: now() });
    }
    return models;
  } catch (error) {
    if (cached?.models?.length) {
      return cached.models;
    }
    throw error;
  }
}

/// The promotion a catalogue entry carries, or null.
///
/// A promotion is display only: it says how much the model is marked down,
/// not what a request is billed — billing is the server's own multiplier.
/// The server publishes only the active one, as `{ percent_off }`, an integer
/// from 1 to 100 where 100 is free. Anything else is a payload this CLI does
/// not understand, and it is shown as no promotion rather than a wrong one.
export function parsePromotion(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const percentOff = raw.percent_off;
  if (!Number.isInteger(percentOff) || percentOff < 1 || percentOff > 100) return null;
  return { percentOff };
}
