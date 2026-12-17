import { join } from "node:path";
import { parse } from "smol-toml";
import { AGY_HOOK_KEY } from "../adapters/agy/hookSettings.js";
import { claudeHome, codexHome, contextError } from "../context/staticScanner.js";
import { redactText, secretValues } from "../context/tokenEstimator.js";
import { agyHookLocations } from "./agyAdapter.js";
import { claudeHookLocations } from "./claudeAdapter.js";
import { checkNativeParent, digest, readNativeFile, readNativeJson, writeNativeFile } from "./nativeConfig.js";

const eventName = /^[A-Z][A-Za-z0-9_]{1,79}$/;
const managedCommand = /\b(?:claude|agy)-session-hook-forwarder(?:-impl)?\.cjs\b/;

function sources(paths) {
  return [
    ...claudeHookLocations(paths, claudeHome), ...agyHookLocations(paths),
    { file: join(codexHome(paths.home), "hooks.json"), harness: "codex", scope: "user" },
    { file: join(codexHome(paths.home), "config.toml"), harness: "codex", scope: "user", readOnly: true },
    ...(paths.workspace ? [{ file: join(paths.workspace, ".codex", "hooks.json"), harness: "codex", scope: "project" }] : []),
  ];
}

function buckets(json, harness) {
  if (harness !== "agy") return json.hooks && typeof json.hooks === "object" ? [["hooks", json.hooks]] : [];
  const named = Object.entries(json).filter(([key, value]) =>
    !["__proto__", "constructor", "prototype"].includes(key) &&
    value && typeof value === "object" && !Array.isArray(value));
  return [[null, json], ...named];
}

function rows(location, json) {
  const { file, harness, scope, readOnly = false } = location;
  const result = [];
  const occurrences = new Map();
  for (const [bucket, events] of buckets(json, harness)) {
    for (const [event, handlers] of Object.entries(events)) {
      if (!eventName.test(event) || !Array.isArray(handlers)) continue;
      for (const [groupIndex, entry] of handlers.entries()) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const grouped = Array.isArray(entry.hooks);
        const group = grouped ? Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "hooks")) : null;
        const items = grouped ? entry.hooks : [entry];
        for (const [hookIndex, hook] of items.entries()) {
          if (!hook || typeof hook !== "object" || Array.isArray(hook)) continue;
          const matcher = group?.matcher || hook.matcher || "*";
          const type = typeof hook.type === "string" ? hook.type : "command";
          const managed = managedCommand.test(hook.command || "") ||
            (harness === "agy" && bucket === AGY_HOOK_KEY && managedCommand.test(JSON.stringify(events)));
          const identity = digest([file, bucket, event, group, hook]);
          const sequence = occurrences.get(identity) || 0;
          occurrences.set(identity, sequence + 1);
          result.push({
            id: digest([identity, sequence]), file, harness, scope, readOnly,
            bucket, event, group, groupIndex, hookIndex, hook,
            matcher: redactText(matcher).slice(0, 160), type, managed, enabled: true,
          });
        }
      }
    }
  }
  return result;
}

function summary(row) {
  const values = secretValues(row.hook, secretValues(process.env));
  for (const record of [row.hook?.env, row.hook?.headers]) {
    for (const value of Object.values(record || {})) {
      if (typeof value === "string" && value.length >= 4) values.add(value);
    }
  }
  return { id: row.id, harness: row.harness, event: row.event, matcher: row.matcher, type: row.type,
    scope: row.scope, managed: row.managed, enabled: row.enabled, readOnly: row.readOnly,
    summary: row.managed ? "OriginRouter" : redactText(row.hook.command || row.hook.url || row.type, values).slice(0, 320),
  };
}

export class HookManager {
  constructor(store) {
    this.store = store;
  }

  read(paths, location) {
    if (location.scope === "project") checkNativeParent(location.file, paths.workspace);
    if (!location.readOnly) return readNativeJson(location.file);
    const raw = readNativeFile(location.file);
    return { raw, json: raw == null ? {} : parse(raw) };
  }

  list(paths) {
    const all = [];
    const files = sources(paths);
    for (const location of files) {
      const { json } = this.read(paths, location);
      all.push(...rows(location, json));
    }
    const visibleFiles = new Set(files.map(({ file }) => file));
    const archived = this.store.get("hooks").filter((row) =>
      visibleFiles.has(row.file) && !all.some((active) => digest([active.file, active.bucket, active.event, active.group, active.hook]) ===
        digest([row.file, row.bucket, row.event, row.group, row.hook])));
    return [...all, ...archived].map(summary);
  }

  change(action, paths, input, { remote }) {
    if (action === "hooks.delete" && remote) throw contextError(403, "direct_required");
    if (action === "hooks.target" && typeof input.enabled !== "boolean") throw contextError(400, "invalid_hook_state");
    const archived = this.store.get("hooks").find((row) => row.id === input.id);
    let active;
    let selection;
    let document;
    for (const location of sources(paths)) {
      if (archived && archived.file !== location.file) continue;
      const current = this.read(paths, location);
      const row = rows(location, current.json).find((row) => row.id === input.id);
      if (row || archived) {
        active = row;
        selection = location;
        document = current;
        break;
      }
    }
    const row = active || archived;
    if (!row || !selection) throw contextError(404, "hook_not_found");
    if (row.managed || managedCommand.test(row.hook?.command || "") || row.readOnly || selection.readOnly ||
        ["__proto__", "constructor", "prototype"].includes(row.bucket)) {
      throw contextError(403, "managed_hook");
    }
    const write = () => writeNativeFile(selection.file, document.raw, JSON.stringify(document.json, null, 2) + "\n");
    if (active && (action === "hooks.delete" || input.enabled === false)) {
      const events = row.bucket == null ? document.json : document.json[row.bucket];
      const handlers = events[row.event];
      if (row.group !== null) {
        const container = handlers[row.groupIndex];
        container.hooks.splice(row.hookIndex, 1);
        if (!container.hooks.length) handlers.splice(row.groupIndex, 1);
      } else {
        handlers.splice(row.groupIndex, 1);
      }
      if (!handlers.length) delete events[row.event];
      if (action === "hooks.target") this.store.update("hooks", row.id, { ...row, enabled: false });
      write();
      if (action === "hooks.delete") this.store.update("hooks", row.id, null);
    } else if (!active && action === "hooks.delete") {
      this.store.update("hooks", row.id, null);
    } else if (!active && input.enabled === true) {
      if (row.harness === "agy" && row.bucket === AGY_HOOK_KEY) throw contextError(403, "managed_hook");
      const events = row.bucket == null ? document.json : (document.json[row.bucket] ||= {});
      const handlers = events[row.event] ||= [];
      if (!Array.isArray(handlers)) throw contextError(409, "extensions_conflict");
      if (row.group !== null) {
        const previous = handlers[row.groupIndex];
        const fields = previous && Object.fromEntries(Object.entries(previous).filter(([key]) => key !== "hooks"));
        if (Array.isArray(previous?.hooks) && digest(fields) === digest(row.group)) {
          previous.hooks.splice(row.hookIndex, 0, row.hook);
        } else {
          handlers.splice(row.groupIndex, 0, { ...row.group, hooks: [row.hook] });
        }
      } else {
        handlers.splice(row.groupIndex, 0, row.hook);
      }
      write();
      this.store.update("hooks", row.id, null);
    }
  }
}
