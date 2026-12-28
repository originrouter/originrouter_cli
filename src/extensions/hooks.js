import { spawn } from "node:child_process";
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

const HARNESS_CAPABILITIES = {
  claude: {
    events: new Set(["PreToolUse", "PostToolUse", "Notification", "Stop", "SubagentStop", "SessionStart", "UserPromptSubmit"]),
    handlers: new Set(["command", "http", "prompt"]),
  },
  codex: {
    events: new Set(["PreToolUse", "PostToolUse", "Notification", "Stop", "SessionStart"]),
    handlers: new Set(["command", "http"]),
  },
  agy: {
    events: new Set(["PreToolUse", "PostToolUse", "Notification", "Stop", "SessionStart"]),
    handlers: new Set(["command", "http"]),
  },
};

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
  return {
    id: row.id,
    harness: row.harness,
    event: row.event,
    matcher: row.matcher,
    type: row.type,
    handlerType: row.type,
    command: row.managed ? null : (typeof row.hook.command === "string" ? redactText(row.hook.command, values) : null),
    url: row.managed ? null : (typeof row.hook.url === "string" ? redactText(row.hook.url, values) : null),
    prompt: row.managed ? null : (typeof row.hook.prompt === "string" ? redactText(row.hook.prompt, values) : null),
    timeoutSec: typeof row.hook.timeout === "number" ? row.hook.timeout : (typeof row.hook.timeoutSec === "number" ? row.hook.timeoutSec : 30),
    recipeId: typeof row.hook.recipeId === "string" ? row.hook.recipeId : null,
    scope: row.scope,
    managed: row.managed,
    enabled: row.enabled,
    readOnly: row.readOnly,
    summary: row.managed ? "OriginRouter" : redactText(row.hook.command || row.hook.url || row.hook.prompt || row.type, values).slice(0, 320),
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

  change(action, paths, input) {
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

  _writableLocation(paths, harness, scope) {
    const candidates = sources(paths).filter(
      (loc) => loc.harness === harness && loc.scope === scope && !loc.readOnly,
    );
    if (!candidates.length) {
      throw contextError(400, "hook_unsupported_for_harness");
    }
    return candidates[0];
  }

  _locateHook(paths, id) {
    const archived = this.store.get("hooks").find((row) => row.id === id);
    let active;
    let selection;
    let document;
    for (const location of sources(paths)) {
      if (archived && archived.file !== location.file) continue;
      const current = this.read(paths, location);
      const row = rows(location, current.json).find((item) => item.id === id);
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
    return { active, archived, row, selection, document };
  }

  _removeActiveFromJson(json, row) {
    const events = row.bucket == null ? json : json[row.bucket];
    const handlers = events?.[row.event];
    if (!Array.isArray(handlers)) return;
    if (row.group !== null) {
      const container = handlers[row.groupIndex];
      if (Array.isArray(container?.hooks)) {
        container.hooks.splice(row.hookIndex, 1);
        if (!container.hooks.length) handlers.splice(row.groupIndex, 1);
      }
    } else {
      handlers.splice(row.groupIndex, 1);
    }
    if (!handlers.length) delete events[row.event];
  }

  _appendToJson(json, harness, event, matcher, hookObj) {
    const bucketKey = harness === "agy" ? "userHooks" : "hooks";
    if (bucketKey === AGY_HOOK_KEY) throw contextError(403, "managed_hook");
    const events = (json[bucketKey] ||= {});
    if (typeof events !== "object" || Array.isArray(events)) {
      throw contextError(409, "extensions_conflict");
    }
    const handlers = (events[event] ||= []);
    if (!Array.isArray(handlers)) throw contextError(409, "extensions_conflict");
    handlers.push({ matcher, hooks: [hookObj] });
  }

  upsert(paths, input = {}) {
    const harness = typeof input.harness === "string" ? input.harness.trim() : "";
    const caps = HARNESS_CAPABILITIES[harness];
    if (!caps) throw contextError(400, "hook_unsupported_for_harness");
    const scope = input.scope === "project" ? "project" : "user";
    if (scope === "project" && !paths.workspace) throw contextError(403, "context_path_forbidden");
    const event = typeof input.event === "string" ? input.event.trim() : "";
    if (!eventName.test(event) || !caps.events.has(event)) {
      throw contextError(400, "hook_unsupported_for_harness");
    }
    const handlerType = typeof input.handlerType === "string"
      ? input.handlerType.trim()
      : (typeof input.type === "string" ? input.type.trim() : "command");
    if (!caps.handlers.has(handlerType)) {
      throw contextError(400, "hook_unsupported_for_harness");
    }
    const matcher = typeof input.matcher === "string" && input.matcher.trim()
      ? input.matcher.trim().slice(0, 160)
      : "*";
    const timeoutSec = Math.min(Math.max(Number(input.timeoutSec) || 30, 1), 300);
    const hookObj = { type: handlerType, timeout: timeoutSec };
    if (handlerType === "command") {
      const cmd = typeof input.command === "string" ? input.command.trim() : "";
      if (!cmd || cmd.length > 4096) throw contextError(400, "invalid_hook_definition");
      if (managedCommand.test(cmd)) throw contextError(403, "managed_hook");
      hookObj.command = cmd;
    } else if (handlerType === "http") {
      const url = typeof input.url === "string" ? input.url.trim() : "";
      if (!/^https?:\/\/\S+$/i.test(url) || url.length > 2048) {
        throw contextError(400, "invalid_hook_definition");
      }
      hookObj.url = url;
    } else if (handlerType === "prompt") {
      const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
      if (!prompt || prompt.length > 4096) throw contextError(400, "invalid_hook_definition");
      hookObj.prompt = prompt;
    }
    if (typeof input.recipeId === "string" && input.recipeId.trim()) {
      hookObj.recipeId = input.recipeId.trim().slice(0, 64);
    }

    // Validate destination BEFORE touching any existing hook.
    const targetLocation = this._writableLocation(paths, harness, scope);
    if (scope === "project") checkNativeParent(targetLocation.file, paths.workspace);

    const editingId = typeof input.id === "string" ? input.id.trim() : "";
    const existing = editingId ? this._locateHook(paths, editingId) : null;

    if (existing && existing.selection.file === targetLocation.file) {
      // Same-file atomic edit: remove old + insert new in memory, write ONCE
      // so `.bak` always retains the pre-edit snapshot and never a deleted state.
      const doc = existing.document.json && typeof existing.document.json === "object"
        ? existing.document.json
        : {};
      if (existing.active) {
        this._removeActiveFromJson(doc, existing.active);
      }
      this._appendToJson(doc, harness, event, matcher, hookObj);
      writeNativeFile(targetLocation.file, existing.document.raw, JSON.stringify(doc, null, 2) + "\n");
      if (existing.archived) {
        this.store.update("hooks", existing.row.id, null);
      }
      return;
    }

    // New hook or cross-file edit: write destination FIRST so a write failure
    // never drops the old hook, then remove the old entry on success.
    const current = this.read(paths, targetLocation);
    const doc = current.json && typeof current.json === "object" ? current.json : {};
    this._appendToJson(doc, harness, event, matcher, hookObj);
    writeNativeFile(targetLocation.file, current.raw, JSON.stringify(doc, null, 2) + "\n");

    if (existing) {
      if (existing.active) {
        const oldDoc = existing.document.json && typeof existing.document.json === "object"
          ? existing.document.json
          : {};
        this._removeActiveFromJson(oldDoc, existing.active);
        writeNativeFile(existing.selection.file, existing.document.raw, JSON.stringify(oldDoc, null, 2) + "\n");
      }
      this.store.update("hooks", existing.row.id, null);
    }
  }

  async test(paths, input = {}) {
    let spec = null;
    if (typeof input.id === "string" && input.id.trim()) {
      const targetId = input.id.trim();
      const archived = this.store.get("hooks").find((row) => row.id === targetId);
      for (const location of sources(paths)) {
        const current = this.read(paths, location);
        const found = rows(location, current.json).find((row) => row.id === targetId);
        if (found) {
          spec = found.hook;
          break;
        }
      }
      if (!spec && archived) spec = archived.hook;
      if (!spec) throw contextError(404, "hook_not_found");
    } else {
      spec = {
        type: input.handlerType || input.type || "command",
        command: input.command,
        url: input.url,
        prompt: input.prompt,
        timeout: input.timeoutSec,
      };
    }

    const handlerType = spec.type || "command";
    const samplePayload = input.samplePayload && typeof input.samplePayload === "object"
      ? input.samplePayload
      : { tool_name: "Write", tool_input: { file_path: "/tmp/sample.dart" } };
    const timeoutMs = Math.min(Math.max(Number(input.timeoutSec || spec.timeout) || 10, 1), 15) * 1000;
    const secrets = secretValues(process.env);
    const started = performance.now();

    if (handlerType === "prompt") {
      return {
        ok: true,
        exitCode: 0,
        decision: "allow",
        durationMs: Math.round(performance.now() - started),
        stdout: "Prompt hook validated (dry-run simulation).",
        stderr: "",
      };
    }

    if (handlerType === "http") {
      const url = typeof spec.url === "string" ? spec.url.trim() : "";
      if (!/^https?:\/\/\S+$/i.test(url)) throw contextError(400, "invalid_hook_definition");
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(samplePayload),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const bodyText = redactText((await resp.text()).slice(0, 4096), secrets);
        const decision = resp.ok ? "allow" : (resp.status === 403 || resp.status === 422 ? "block" : "error");
        return {
          ok: resp.ok,
          exitCode: resp.status,
          decision,
          durationMs: Math.round(performance.now() - started),
          stdout: bodyText,
          stderr: resp.ok ? "" : `HTTP ${resp.status}`,
        };
      } catch (err) {
        return {
          ok: false,
          exitCode: 1,
          decision: "error",
          durationMs: Math.round(performance.now() - started),
          stdout: "",
          stderr: redactText(String(err?.message || err), secrets).slice(0, 2000),
        };
      }
    }

    const command = typeof spec.command === "string" ? spec.command.trim() : "";
    if (!command) throw contextError(400, "invalid_hook_definition");
    const shell = process.platform === "win32" ? (process.env.COMSPEC || "cmd.exe") : "/bin/sh";
    const shellArgs = process.platform === "win32" ? ["/c", command] : ["-c", command];

    return await new Promise((resolveRun) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      // Match real Claude Code / Codex / AGY runtime behavior: pass event
      // context strictly via stdin JSON — never inject fake CLAUDE_FILE_PATH
      // or TOOL_INPUT env vars that real harnesses do not provide.
      const child = spawn(shell, shellArgs, {
        cwd: paths.workspace || paths.home,
        env: {
          ...process.env,
          ORIGINROUTER_HOOK_DRY_RUN: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGKILL"); } catch {}
      }, timeoutMs);

      child.stdout?.on("data", (chunk) => {
        if (stdout.length < 4096) stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk) => {
        if (stderr.length < 4096) stderr += chunk.toString("utf8");
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolveRun({
          ok: false,
          exitCode: 1,
          decision: "error",
          durationMs: Math.round(performance.now() - started),
          stdout: redactText(stdout.slice(0, 4096), secrets),
          stderr: redactText(String(err?.message || err), secrets).slice(0, 2000),
        });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const exitCode = timedOut ? 124 : (typeof code === "number" ? code : 1);
        const decision = exitCode === 0 ? "allow" : (exitCode === 2 ? "block" : "error");
        resolveRun({
          ok: exitCode === 0 || exitCode === 2,
          exitCode,
          decision,
          durationMs: Math.round(performance.now() - started),
          stdout: redactText(stdout.slice(0, 4096), secrets),
          stderr: timedOut
            ? "Hook dry-run timed out"
            : redactText(stderr.slice(0, 4096), secrets),
        });
      });
      try {
        child.stdin?.end(JSON.stringify(samplePayload));
      } catch {}
    });
  }
}
