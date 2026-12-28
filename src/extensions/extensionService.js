import { accessSync, constants, unlinkSync } from "node:fs";
import { delimiter, join } from "node:path";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { z } from "zod";
import { authorizedWorkspace, contextError } from "../context/staticScanner.js";
import { redactText, secretValues } from "../context/tokenEstimator.js";
import { claudeAdapter } from "./claudeAdapter.js";
import { codexAdapter } from "./codexAdapter.js";
import { agyAdapter } from "./agyAdapter.js";
import { DisabledExtensionStore } from "./disabledStore.js";
import { checkNativeParent, digest, readNativeFile } from "./nativeConfig.js";
import { atomicWriteFileSync } from "../utils/atomicFile.js";
import { HookManager } from "./hooks.js";
import { accessRule, inventoryRules } from "./rules.js";
import { SkillManager } from "./skills.js";
import { probeMcp } from "./mcpProber.js";
import {
  appendControlAudit,
  assertRemoteWriteAllowed,
  readRemoteWritePolicy,
  writeRemoteWritePolicy,
} from "./remoteWritePolicy.js";

const adapters = [claudeAdapter, codexAdapter, agyAdapter];
const harnesses = adapters.map((adapter) => adapter.name);

function installedHarnesses() {
  const directories = (process.env.PATH || "").split(delimiter).filter(Boolean);
  const suffixes = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  return harnesses.filter((name) => directories.some((directory) => suffixes.some((suffix) => {
    try {
      accessSync(join(directory, name + suffix), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  })));
}
const managedMcp = new Set(["originrouter", "originrouter_device", "originrouter_native_device", "originrouter_collab"]);
const validName = /^[\w][\w.-]{0,95}$/;
const str = z.string().max(4096);
const keyValues = z.record(z.string().min(1).max(191), str);
const patchSchema = z.object({
  set: keyValues.optional(),
  remove: z.array(z.string().min(1).max(191)).max(256).optional(),
}).strict();

function applyCredentialPatch(existing, patch) {
  const next = { ...(existing || {}) };
  for (const key of patch.remove || []) {
    delete next[key];
  }
  for (const [key, value] of Object.entries(patch.set || {})) {
    next[key] = value;
  }
  return next;
}
const inputSchema = z.object({
  command: str.optional(),
  args: z.array(str).max(128).optional(),
  cwd: str.optional(),
  url: z.url({ protocol: /^https?$/ }).max(4096).optional(),
  env: keyValues.optional(),
  headers: keyValues.optional(),
  type: z.enum(["stdio", "http", "sse"]).optional(),
}).strict().refine((data) => Boolean(data.command?.trim()) !== Boolean(data.url) &&
  (data.type == null || (data.type === "stdio") === !data.url));

function nameOf(name) {
  if (typeof name !== "string" || !validName.test(name) ||
      ["__proto__", "constructor", "prototype"].includes(name)) throw contextError(400, "invalid_mcp_name");
  if (managedMcp.has(name)) throw contextError(403, "managed_mcp");
  return name;
}

function scopeOf(scope) {
  if (scope !== undefined && scope !== "user" && scope !== "project") throw contextError(400, "invalid_extension_scope");
  return scope || "user";
}

function targetNames(targets) {
  if (!Array.isArray(targets) || !targets.length || targets.some((name) => !harnesses.includes(name))) {
    throw contextError(400, "invalid_mcp_targets");
  }
  return [...new Set(targets)];
}

function canonical(config) {
  return { command: config.command || null, args: config.args || [], cwd: config.cwd || null,
    url: config.url || config.httpUrl || null, headers: config.headers || config.http_headers || {},
    type: config.type === "sse" ? "sse" : config.url || config.httpUrl ? "http" : "stdio", env: config.env || {} };
}

function adapted(config, harness) {
  const value = canonical(config);
  if (harness === "codex") {
    if (value.type === "sse") throw contextError(400, "codex_sse_unsupported");
    return value.url ? { url: value.url, http_headers: value.headers, enabled: true }
      : { command: value.command, args: value.args, env: value.env, ...(value.cwd ? { cwd: value.cwd } : {}), enabled: true };
  }
  if (value.type === "http" && harness === "agy") return { httpUrl: value.url, headers: value.headers };
  return value.url ? { type: value.type, url: value.url, headers: value.headers }
    : { command: value.command, args: value.args, env: value.env, ...(value.cwd ? { cwd: value.cwd } : {}) };
}

function publicEntry(config) {
  const value = canonical(config);
  const credentials = new Set([
    ...secretValues(process.env), ...secretValues(config),
    ...Object.values(value.env).filter((value) => typeof value === "string" && value.length >= 4),
    ...Object.values(value.headers).filter((value) => typeof value === "string" && value.length >= 4),
  ]);
  const redact = (value) => redactText(value, credentials);
  let url = null;
  if (value.url) {
    try {
      const parsed = new URL(value.url);
      // Query strings, fragments and userinfo can contain bearer material.
      url = redact(parsed.origin + parsed.pathname);
    } catch {
      url = null;
    }
  }
  return { transport: value.type, command: value.command ? redact(value.command) : null,
    args: value.args.map(redact), url,
    envKeys: Object.keys(value.env),
    headerKeys: Object.keys(value.headers),
    maskedEnv: Object.fromEntries(Object.keys(value.env).map((key) => [key, "••••"])),
  };
}

export class ExtensionService {
  constructor({ stateDir, catalog, deviceId, home = homedir(), probe = probeMcp, verifyTrustedPeer = null } = {}) {
    this.stateDir = stateDir;
    this.home = home;
    this.catalog = catalog;
    this.deviceId = deviceId;
    this.verifyTrustedPeer = verifyTrustedPeer;
    this.store = new DisabledExtensionStore(stateDir);
    this.probe = probe;
    this.skills = new SkillManager(this.store, stateDir);
    this.hooks = new HookManager(this.store);
    this.tail = Promise.resolve();
    this.probes = new Map();
  }

  paths(workspacePath) {
    return authorizedWorkspace(this.catalog, this.deviceId, workspacePath)
      .then((workspace) => ({ home: this.home, workspace }));
  }

  mcpState(paths) {
    const groups = new Map();
    const add = (scope, name, harness, config, disabled, archived) => {
      const key = JSON.stringify([scope, name]);
      if (!groups.has(key)) groups.set(key, { name, scope, rows: new Map() });
      const group = groups.get(key);
      if (!group.rows.has(harness) || !archived) group.rows.set(harness, { config, disabled, archived });
    };
    for (const scope of paths.workspace ? ["user", "project"] : ["user"]) {
      for (const adapter of adapters) {
        for (const { name, config } of adapter.list(scope, paths)) {
          add(scope, name, adapter.name, config, config.enabled === false, false);
        }
      }
      for (const row of this.store.get("mcp")) {
        if (row.scope === scope && (row.workspace || "") === (scope === "project" ? paths.workspace : "")) {
          add(scope, row.name, row.harness, row.config, true, true);
        }
      }
    }
    return [...groups.values()];
  }

  mcpPublic(group, paths) {
    const { rows, name, scope } = group;
    const first = [...rows.values()].find(({ disabled }) => !disabled) || rows.values().next().value;
    return {
      ...publicEntry(first.config), name, scope,
      originrouterManaged: managedMcp.has(name),
      conflict: new Set([...rows.values()].map(({ config }) => {
        const { command, url } = canonical(config);
        return JSON.stringify([command, url]);
      })).size > 1,
      targets: Object.fromEntries(harnesses.map((harness) => [harness, !rows.has(harness) ? "absent"
        : rows.get(harness).disabled ? "disabled" : "enabled"])),
      targetDefinitions: Object.fromEntries([...rows].map(([harness, row]) => [harness, publicEntry(row.config)])),
      revision: digest([...rows].map(([harness, { config, disabled }]) => [harness, config, disabled])),
      ...(this.probes.get(JSON.stringify([paths.workspace, scope, name])) || {}),
    };
  }

  async inventory(paths) {
    const [rules, skills] = await Promise.all([inventoryRules(paths), this.skills.list(paths)]);
    return {
      schemaVersion: 1,
      capabilities: {
        mcpPatchCredentials: true,
        mcpProbeDiagnostics: true,
        skillsInspect: true,
        skillsRead: true,
        skillsUpdate: true,
        hooksUpsert: true,
        hooksTest: true,
        remoteE2eeTier2: true,
      },
      remoteWritePolicy: readRemoteWritePolicy(this.stateDir),
      installedHarnesses: installedHarnesses(),
      mcp: this.mcpState(paths).map((group) => this.mcpPublic(group, paths)),
      ...rules,
      hooks: this.hooks.list(paths),
      skills: skills.map(({ directory, workspace, key, linkedTargets, ...row }) => row),
      workspaces: (this.catalog?.listWorkspaces?.({ deviceId: this.deviceId, limit: 200 }) || []).map(
        ({ canonical_path, display_name }) => ({ path: canonical_path, label: display_name }),
      ),
    };
  }

  mutation(operation) {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => {});
    return result;
  }

  updateMcpTargets(targets, scope, paths, write) {
    const archive = this.store.path;
    const originals = new Map([[archive, readNativeFile(archive)]]);
    const observed = new Map();
    const adaptersByTarget = new Map(targets.map((target) => [target, adapters.find(({ name }) => name === target)]));
    for (const adapter of adaptersByTarget.values()) {
      const file = adapter.configPath(scope, paths);
      if (!file) throw contextError(400, "extension_scope_unsupported");
      checkNativeParent(file, scope === "project" ? paths.workspace : "");
      originals.set(file, readNativeFile(file));
    }
    try {
      for (const [target, adapter] of adaptersByTarget) {
        const file = adapter.configPath(scope, paths);
        if (readNativeFile(file) !== originals.get(file)) throw contextError(409, "extensions_conflict");
        try {
          write(target, adapter);
        } finally {
          observed.set(file, readNativeFile(file));
          observed.set(archive, readNativeFile(archive));
        }
      }
    } catch (error) {
      let recoveryFailed = false;
      for (const [file, written] of observed) {
        const original = originals.get(file);
        if (original === written) continue;
        try {
          if (readNativeFile(file) !== written) {
            recoveryFailed = true;
          } else if (original == null) {
            unlinkSync(file);
          } else {
            atomicWriteFileSync(file, original, { mode: 0o600 });
          }
        } catch {
          recoveryFailed = true;
        }
      }
      if (recoveryFailed) throw contextError(500, "extension_recovery_failed");
      throw error;
    }
  }

  async handle(action, input = {}, { remote = false, sourceDeviceId = "" } = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw contextError(400, "invalid_extension_request");
    if (action === "policy.set") {
      const currentPolicy = readRemoteWritePolicy(this.stateDir);
      if (remote && currentPolicy === "direct_only") {
        appendControlAudit(this.stateDir, {
          action: "extensions.policy.set",
          tier: 2,
          remote,
          sourceDeviceId,
          target: input.remoteWritePolicy,
          outcome: "denied",
          reason: "direct_required",
        });
        throw contextError(403, "direct_required");
      }
      if (remote) {
        const verified = typeof this.verifyTrustedPeer === "function"
          ? await this.verifyTrustedPeer(sourceDeviceId)
          : false;
        if (!verified) {
          appendControlAudit(this.stateDir, {
            action: "extensions.policy.set",
            tier: 2,
            remote,
            sourceDeviceId,
            target: input.remoteWritePolicy,
            outcome: "denied",
            reason: "verified_device_required",
          });
          throw contextError(403, "verified_device_required");
        }
      }
      const nextPolicy = writeRemoteWritePolicy(this.stateDir, input.remoteWritePolicy);
      appendControlAudit(this.stateDir, {
        action: "extensions.policy.set",
        tier: 2,
        remote,
        sourceDeviceId,
        target: nextPolicy,
        outcome: "ok",
      });
      return { remoteWritePolicy: nextPolicy };
    }
    const paths = await this.paths(input.workspacePath);
    if (action === "inventory") return this.inventory(paths);
    if (action === "rules.get") return accessRule(action, paths, input);
    if (action === "rules.set" || action === "rules.link") {
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier: 1,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: `extensions.${action}`,
        target: input.path || paths.workspace || null,
      });
      return this.mutation(() => accessRule(action, paths, input));
    }
    if (action === "skills.inspect") {
      return this.skills.inspect(paths, input, { remote });
    }
    if (action === "skills.read") {
      return this.skills.read(paths, input);
    }
    if (action === "skills.check") {
      return this.skills.checkUpdates(paths, input);
    }
    if (action === "skills.update") {
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier: 1,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: "extensions.skills.update",
        target: input.id || null,
      });
      return this.mutation(async () => {
        await this.skills.update(paths, input);
        appendControlAudit(this.stateDir, {
          action: "extensions.skills.update",
          tier: 1,
          remote,
          sourceDeviceId,
          target: input.id || null,
          outcome: "ok",
        });
        return this.inventory(paths);
      });
    }
    if (["skills.install", "skills.target", "skills.delete"].includes(action)) {
      const tier = action === "skills.install" ? 2 : 1;
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: `extensions.${action}`,
        target: input.name || input.id || input.source || null,
      });
      return this.mutation(async () => {
        await this.skills.change(action, paths, input, { remote });
        if (tier >= 2 || action === "skills.delete") {
          appendControlAudit(this.stateDir, {
            action: `extensions.${action}`,
            tier,
            remote,
            sourceDeviceId,
            target: input.name || input.id || input.source || null,
            outcome: "ok",
          });
        }
        return this.inventory(paths);
      });
    }
    if (action === "hooks.test") {
      const hasSavedId = typeof input.id === "string" && input.id.trim().length > 0;
      const tier = hasSavedId ? 1 : 2;
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: "extensions.hooks.test",
        target: hasSavedId ? input.id.trim() : `draft:${input.handlerType || input.type || "command"}`,
      });
      const result = await this.hooks.test(paths, input);
      if (tier >= 2) {
        appendControlAudit(this.stateDir, {
          action: "extensions.hooks.test",
          tier,
          remote,
          sourceDeviceId,
          target: `draft:${input.handlerType || input.type || "command"}`,
          outcome: result?.ok ? "ok" : "error",
        });
      }
      return result;
    }
    if (action === "hooks.upsert") {
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier: 2,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: "extensions.hooks.upsert",
        target: `${input.harness || ""}:${input.event || ""}`,
      });
      return this.mutation(() => {
        this.hooks.upsert(paths, input);
        appendControlAudit(this.stateDir, {
          action: "extensions.hooks.upsert",
          tier: 2,
          remote,
          sourceDeviceId,
          target: `${input.harness || ""}:${input.event || ""}`,
          outcome: "ok",
        });
        return this.inventory(paths);
      });
    }
    if (action === "hooks.target" || action === "hooks.delete") {
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier: 1,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: `extensions.${action}`,
        target: input.id || null,
      });
      return this.mutation(() => {
        this.hooks.change(action, paths, input);
        if (action === "hooks.delete") {
          appendControlAudit(this.stateDir, {
            action: "extensions.hooks.delete",
            tier: 1,
            remote,
            sourceDeviceId,
            target: input.id || null,
            outcome: "ok",
          });
        }
        return this.inventory(paths);
      });
    }
    if (!action.startsWith("mcp.")) throw contextError(404, "unsupported");
    const name = nameOf(input.name);
    const scope = scopeOf(input.scope);
    if (scope === "project" && !paths.workspace) throw contextError(403, "context_path_forbidden");
    if (action === "mcp.test") {
      const group = this.mcpState(paths).find((row) => row.name === name && row.scope === scope);
      const harness = input.harness ?? [...group?.rows || []].find(([, row]) => !row.disabled)?.[0];
      const row = group?.rows.get(harness);
      if (!row) throw contextError(404, "mcp_not_found");
      const adapter = adapters.find((value) => value.name === harness);
      const config = row.config;
      const result = await this.probe(config, { cwd: scope === "project" ? paths.workspace : dirname(adapter.configPath(scope, paths)) });
      const key = JSON.stringify([paths.workspace, scope, name]);
      this.probes.delete(key);
      this.probes.set(key, {
        toolCount: result.toolCount,
        estimatedTokens: result.estimatedTokens,
        lastProbe: {
          ok: Boolean(result.ok),
          latencyMs: result.latencyMs ?? null,
          checkedAt: new Date().toISOString(),
          errorCode: result.errorCode ?? null,
          errorDetail: result.errorDetail ?? null,
          stderrTail: result.stderrTail ?? null,
        },
      });
      if (this.probes.size > 128) this.probes.delete(this.probes.keys().next().value);
      return result;
    }
    if (action === "mcp.upsert") {
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier: 2,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: "extensions.mcp.upsert",
        target: name,
      });
    } else if (action === "mcp.target" || action === "mcp.delete") {
      await assertRemoteWriteAllowed({
        stateDir: this.stateDir,
        tier: 1,
        remote,
        sourceDeviceId,
        verifyTrustedPeer: this.verifyTrustedPeer,
        action: `extensions.${action}`,
        target: name,
      });
    }
    return this.mutation(() => {
      const group = this.mcpState(paths).find((row) => row.name === name && row.scope === scope);
      if (input.revision && (!group || this.mcpPublic(group, paths).revision !== input.revision)) {
        throw contextError(409, "extensions_conflict");
      }
      const archiveKey = (harness) => JSON.stringify([scope, scope === "project" ? paths.workspace : "", name, harness]);
      if (action === "mcp.upsert") {
        const definition = inputSchema.safeParse(input.definition);
        if (!definition.success) throw contextError(400, "invalid_mcp_definition");
        const envPatch = input.envPatch != null ? patchSchema.safeParse(input.envPatch) : null;
        if (envPatch && !envPatch.success) throw contextError(400, "invalid_mcp_definition");
        const headersPatch = input.headersPatch != null ? patchSchema.safeParse(input.headersPatch) : null;
        if (headersPatch && !headersPatch.success) throw contextError(400, "invalid_mcp_definition");
        const targets = targetNames(input.targets);
        if (group && !input.revision && targets.some((harness) => group.rows.has(harness))) {
          throw contextError(409, "extensions_conflict");
        }
        const updates = targets.map((harness) => {
          const previous = group?.rows.get(harness)?.config;
          const keep = previous ? canonical(previous) : {};
          const merged = { ...keep, ...definition.data };
          if (definition.data.command) merged.url = null;
          if (definition.data.url) merged.command = null;
          if (input.keepUrl === true && previous && keep.url) merged.url = keep.url;
          if (input.keepArgs === true && previous) merged.args = keep.args;
          if (envPatch) {
            merged.env = applyCredentialPatch(keep.env, envPatch.data);
          }
          if (headersPatch) {
            merged.headers = applyCredentialPatch(keep.headers, headersPatch.data);
          }

          return [harness, adapted(merged, harness)];
        });
        const byHarness = new Map(updates);
        this.updateMcpTargets(targets, scope, paths, (harness, adapter) => {
          adapter.write(scope, paths, name, byHarness.get(harness));
          this.store.update("mcp", archiveKey(harness), null);
        });
        appendControlAudit(this.stateDir, {
          action: "extensions.mcp.upsert",
          tier: 2,
          remote,
          sourceDeviceId,
          target: name,
          outcome: "ok",
        });
      } else if (action === "mcp.target") {
        const [harness] = targetNames([input.harness]);
        const adapter = adapters.find((row) => row.name === harness);
        const row = group?.rows.get(harness);
        if (!group) throw contextError(404, "mcp_not_found");
        if (typeof input.enabled !== "boolean") throw contextError(400, "invalid_mcp_target");
        if (!input.enabled) {
          if (row && !row.disabled) {
            if (harness === "codex") {
              adapter.write(scope, paths, name, { ...row.config, enabled: false });
            } else {
              this.store.update("mcp", archiveKey(harness), { name, harness, scope,
                workspace: scope === "project" ? paths.workspace : "", config: row.config });
              adapter.write(scope, paths, name, null);
            }
          }
        } else if (!row || row.disabled || input.sourceHarness && input.sourceHarness !== harness) {
          if (this.mcpPublic(group, paths).conflict && !input.sourceHarness) throw contextError(409, "mcp_source_required");
          const source = input.sourceHarness ? group.rows.get(input.sourceHarness) :
            row || [...group.rows.values()].find((item) => !item.disabled) || group.rows.values().next().value;
          if (!source) throw contextError(400, "invalid_mcp_source");
          const config = source === row ? (harness === "codex" ? { ...row.config, enabled: true } : row.config)
            : adapted(source.config, harness);
          adapter.write(scope, paths, name, config);
          this.store.update("mcp", archiveKey(harness), null);
        }
      } else if (action === "mcp.delete") {
        const targets = targetNames(input.targets).filter((harness) => group?.rows.has(harness));
        this.updateMcpTargets(targets, scope, paths, (harness, adapter) => {
          adapter.write(scope, paths, name, null);
          this.store.update("mcp", archiveKey(harness), null);
        });
        appendControlAudit(this.stateDir, {
          action: "extensions.mcp.delete",
          tier: 1,
          remote,
          sourceDeviceId,
          target: name,
          outcome: "ok",
        });
      } else {
        throw contextError(404, "unsupported");
      }
      this.probes.delete(JSON.stringify([paths.workspace, scope, name]));
      return this.inventory(paths);
    });
  }
}

export function extensionHttpAction(method, pathname) {
  const base = "/agent/local/extensions/";
  if (!pathname.startsWith(base)) return null;
  const path = pathname.slice(base.length);
  if (method === "GET" && path === "inventory") return { action: "inventory" };
  if (method === "PUT" && path === "policy") return { action: "policy.set" };
  if (method === "POST" && path === "mcp") return { action: "mcp.upsert" };
  if (path === "rules/content" && ["GET", "PUT"].includes(method)) {
    return { action: method === "GET" ? "rules.get" : "rules.set" };
  }
  if (path === "rules/link" && method === "POST") return { action: "rules.link" };
  if (path === "skills/inspect" && method === "POST") return { action: "skills.inspect" };
  if (path === "skills/check" && method === "POST") return { action: "skills.check" };
  if (path === "skills/install" && method === "POST") return { action: "skills.install" };
  const skillContent = /^skills\/([^/]+)\/content$/.exec(path);
  if (skillContent && method === "GET") {
    return { action: "skills.read", id: decodeURIComponent(skillContent[1]) };
  }
  const skillUpdate = /^skills\/([^/]+)\/update$/.exec(path);
  if (skillUpdate && method === "POST") {
    return { action: "skills.update", id: decodeURIComponent(skillUpdate[1]) };
  }
  if (path === "hooks" && method === "POST") return { action: "hooks.upsert" };
  if (path === "hooks/test" && method === "POST") return { action: "hooks.test" };
  const hookTest = /^hooks\/([^/]+)\/test$/.exec(path);
  if (hookTest && method === "POST") {
    return { action: "hooks.test", id: decodeURIComponent(hookTest[1]) };
  }
  const hook = /^hooks\/([^/]+)$/.exec(path);
  if (hook && ["PUT", "PATCH", "DELETE"].includes(method)) {
    return {
      action: method === "PUT" ? "hooks.upsert" : method === "PATCH" ? "hooks.target" : "hooks.delete",
      id: decodeURIComponent(hook[1]),
    };
  }
  const skill = /^skills\/([^/]+)$/.exec(path);
  if (skill && ["PATCH", "DELETE"].includes(method)) {
    return { action: method === "PATCH" ? "skills.target" : "skills.delete", id: skill[1] };
  }
  const match = /^mcp\/([^/]+)(?:\/(target|test))?$/.exec(path);
  if (!match) return null;
  const actions = { "PUT:": "mcp.upsert", "DELETE:": "mcp.delete",
    "PATCH:target": "mcp.target", "POST:test": "mcp.test" };
  const action = actions[method + ":" + (match[2] || "")];
  return action ? { action, name: decodeURIComponent(match[1]) } : null;
}
