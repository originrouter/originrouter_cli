import { z } from "zod";
import { join } from "node:path";
import { getStateDir } from "../persistence/state.js";
import { accountSelectionRoot } from "../persistence/accounts.js";
import { readNativeJson, writeNativeFile } from "../extensions/nativeConfig.js";
import { configureAgyDeviceMcp } from "../adapters/agy/mcpSettings.js";

const schema = z.object({
  deviceTools: z.object({ remoteEnv: z.boolean(), scheduled: z.boolean(), drive: z.boolean().optional() }).strict(),
  customInstructions: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    title: z.string().trim().min(1).max(120),
    content: z.string().trim().min(1).max(8000),
    enabled: z.boolean(),
    targets: z.array(z.enum(["claude", "codex"])).min(1).max(2),
  }).strict()).max(32),
}).strict().refine((value) => new Set(value.customInstructions.map(({ id }) => id)).size === value.customInstructions.length);

function deviceConfigPath(stateDir) {
  return join(accountSelectionRoot(stateDir || getStateDir()), "config.json");
}

function readDeviceConfig(stateDir) {
  return readNativeJson(deviceConfigPath(stateDir)).json;
}

function writeDeviceConfig(stateDir, config) {
  const path = deviceConfigPath(stateDir);
  const { raw, json } = readNativeJson(path);
  const next = { ...json, agent: { ...json.agent, injections: config.agent.injections } };
  writeNativeFile(path, raw, JSON.stringify(next, null, 2) + "\n");
}

export function agentInjections(config) {
  // A malformed file cannot prevent an already configured Agent from starting.
  // The management API reads it strictly so saving cannot overwrite it.
  if (config == null) {
    try { config = readDeviceConfig(); } catch { config = {}; }
  }
  const { deviceTools, customInstructions } = config.agent?.injections || {};
  return {
    deviceTools: {
      remoteEnv: deviceTools?.remoteEnv !== false,
      scheduled: deviceTools?.scheduled !== false,
      drive: deviceTools?.drive !== false,
    },
    customInstructions: (Array.isArray(customInstructions) ? customInstructions : [])
      .map((entry) => schema.shape.customInstructions.element.safeParse(entry))
      .filter(({ success }) => success)
      .map(({ data }) => data).slice(0, 32),
  };
}

export function deviceToolGroups(config) {
  const { remoteEnv, scheduled, drive } = agentInjections(config).deviceTools;
  return [
    ...(remoteEnv ? ["remote_env"] : []),
    ...(scheduled ? ["scheduled"] : []),
    ...(drive ? ["drive"] : []),
  ];
}

export function appendedInstructions(runtime, config) {
  return agentInjections(config).customInstructions
    .filter(({ enabled, targets }) => enabled && targets.includes(runtime))
    .map(({ content }) => content)
    .join("\n\n").slice(0, 8000);
}

export class AgentInjectionService {
  constructor({ stateDir, remote, scheduled, read = () => readDeviceConfig(stateDir),
    write = (value) => writeDeviceConfig(stateDir, value), syncAgy = configureAgyDeviceMcp } = {}) {
    this.remote = remote;
    this.scheduled = scheduled;
    this.read = read;
    this.write = write;
    this.syncAgy = syncAgy;
    this.tail = Promise.resolve();
  }

  async get() {
    const config = agentInjections(this.read());
    return {
      config,
      lockedItems: ["hooks.originrouter_sync", "mcp.originrouter_collab"],
      deviceHints: {
        remoteHostCount: this.remote?.store?.list().length ?? 0,
        scheduledTaskCount: this.scheduled?.store?.list().length ?? 0,
      },
    };
  }

  set(value) {
    const result = this.tail.then(async () => {
      const config = schema.safeParse(value);
      if (!config.success) {
        throw Object.assign(new Error("Invalid injection configuration"), { code: "invalid_injections", statusCode: 400 });
      }
      const previous = this.read();
      const priorGroups = deviceToolGroups(previous);
      const next = { ...previous, agent: { ...previous.agent, injections: config.data } };
      const nextGroups = deviceToolGroups(next);
      if (String(nextGroups) !== String(priorGroups)) {
        await this.syncAgy({ remove: !nextGroups.length, onlyIfConfigured: true });
      }
      try {
        const latest = this.read();
        this.write({ ...latest, agent: { ...latest.agent, injections: config.data } });
      } catch (error) {
        if (String(nextGroups) !== String(priorGroups)) {
          await this.syncAgy({ remove: !priorGroups.length, onlyIfConfigured: true });
        }
        throw error;
      }
      return this.get();
    });
    this.tail = result.catch(() => {});
    return result;
  }
}
