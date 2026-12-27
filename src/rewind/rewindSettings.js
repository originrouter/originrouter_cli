import { realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { getStateDir } from "../persistence/state.js";
import { accountSelectionRoot } from "../persistence/accounts.js";
import { readNativeJson, writeNativeFile } from "../extensions/nativeConfig.js";

export const DEFAULT_REWIND_MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
export const DEFAULT_REWIND_MAX_TOTAL_BYTES = 500 * 1024 * 1024; // 500 MB
export const DEFAULT_REWIND_RETENTION_DAYS = 14;
export const MIN_REWIND_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_REWIND_TOTAL_BYTES = 5 * 1024 * 1024 * 1024;

const workspaceOverrideValue = z.enum(["enabled", "disabled"]);

const rewindSettingsSchema = z.object({
  enabled: z.boolean(),
  maxFileBytes: z.number().int().min(64 * 1024).max(50 * 1024 * 1024).default(DEFAULT_REWIND_MAX_FILE_BYTES),
  maxTotalBytes: z.number().int().min(MIN_REWIND_TOTAL_BYTES).max(MAX_REWIND_TOTAL_BYTES).default(DEFAULT_REWIND_MAX_TOTAL_BYTES),
  retentionDays: z.number().int().min(1).max(180).default(DEFAULT_REWIND_RETENTION_DAYS),
  workspaceOverrides: z.record(z.string().min(1).max(2048), workspaceOverrideValue).default({}),
}).strict();

function canonicalWorkspaceKey(workspacePath) {
  const raw = String(workspacePath || "").trim();
  if (!raw) return "";
  try {
    return realpathSync(raw);
  } catch {
    return raw;
  }
}

function deviceConfigPath(stateDir) {
  return join(accountSelectionRoot(stateDir || getStateDir()), "config.json");
}

function readDeviceConfig(stateDir) {
  return readNativeJson(deviceConfigPath(stateDir)).json;
}

function writeDeviceConfig(stateDir, nextRewind) {
  const path = deviceConfigPath(stateDir);
  const { raw, json } = readNativeJson(path);
  const next = { ...json, agent: { ...json.agent, rewind: nextRewind } };
  writeNativeFile(path, raw, JSON.stringify(next, null, 2) + "\n");
}

export function normalizeRewindSettings(raw) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const parsed = rewindSettingsSchema.safeParse({
    enabled: input.enabled !== false,
    maxFileBytes: Number.isInteger(input.maxFileBytes) ? input.maxFileBytes : DEFAULT_REWIND_MAX_FILE_BYTES,
    maxTotalBytes: Number.isInteger(input.maxTotalBytes) ? input.maxTotalBytes : DEFAULT_REWIND_MAX_TOTAL_BYTES,
    retentionDays: Number.isInteger(input.retentionDays) ? input.retentionDays : DEFAULT_REWIND_RETENTION_DAYS,
    workspaceOverrides: input.workspaceOverrides && typeof input.workspaceOverrides === "object" && !Array.isArray(input.workspaceOverrides)
      ? input.workspaceOverrides
      : {},
  });
  if (parsed.success) return parsed.data;
  return {
    enabled: true,
    maxFileBytes: DEFAULT_REWIND_MAX_FILE_BYTES,
    maxTotalBytes: DEFAULT_REWIND_MAX_TOTAL_BYTES,
    retentionDays: DEFAULT_REWIND_RETENTION_DAYS,
    workspaceOverrides: {},
  };
}

export class RewindSettingsService {
  constructor({
    stateDir,
    read = () => readDeviceConfig(stateDir),
    write = (value) => writeDeviceConfig(stateDir, value),
  } = {}) {
    this.stateDir = stateDir;
    this.read = read;
    this.write = write;
    this.sessionOverrides = new Map();
    this.tail = Promise.resolve();
  }

  getConfig() {
    try {
      const doc = this.read();
      return normalizeRewindSettings(doc?.agent?.rewind);
    } catch {
      return normalizeRewindSettings({});
    }
  }

  async get() {
    return {
      config: this.getConfig(),
      sessionOverrides: Object.fromEntries(this.sessionOverrides.entries()),
    };
  }

  setSessionOverride(sessionId, enabled) {
    const id = String(sessionId || "").trim();
    if (!id) return;
    if (enabled === null || enabled === undefined) {
      this.sessionOverrides.delete(id);
    } else {
      this.sessionOverrides.set(id, Boolean(enabled));
    }
  }

  clearSessionOverride(sessionId) {
    this.sessionOverrides.delete(String(sessionId || "").trim());
  }

  /**
   * 3-level resolution order:
   *   1) Per-session temporary toggle (highest priority)
   *   2) Per-workspace override
   *   3) Device default
   */
  isEnabled({ workspacePath = "", sessionId = "" } = {}) {
    const sid = String(sessionId || "").trim();
    if (sid && this.sessionOverrides.has(sid)) {
      return Boolean(this.sessionOverrides.get(sid));
    }
    const cfg = this.getConfig();
    const wsKey = canonicalWorkspaceKey(workspacePath);
    if (wsKey && cfg.workspaceOverrides[wsKey]) {
      return cfg.workspaceOverrides[wsKey] === "enabled";
    }
    return cfg.enabled !== false;
  }

  set(value) {
    const result = this.tail.then(async () => {
      const normalized = {};
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const overrides = {};
        if (value.workspaceOverrides && typeof value.workspaceOverrides === "object" && !Array.isArray(value.workspaceOverrides)) {
          for (const [k, v] of Object.entries(value.workspaceOverrides)) {
            const key = canonicalWorkspaceKey(k);
            if (key) overrides[key] = v;
          }
        }
        Object.assign(normalized, {
          ...value,
          workspaceOverrides: overrides,
        });
      }
      const parsed = rewindSettingsSchema.safeParse(normalized);
      if (!parsed.success) {
        throw Object.assign(new Error("Invalid rewind settings"), {
          code: "invalid_rewind_settings",
          statusCode: 400,
        });
      }
      this.write(parsed.data);
      return this.get();
    });
    this.tail = result.catch(() => {});
    return result;
  }
}
