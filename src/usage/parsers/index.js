import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

import { parseAgyUsage } from "./agyUsageParser.js";
import { parseClaudeUsage } from "./claudeUsageParser.js";
import { parseCodexUsage } from "./codexUsageParser.js";

const agyRoots = ["antigravity-cli", "antigravity", "antigravity-ide"];

async function entries(path) {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
}

async function* jsonlTree(root, recursive) {
  for (const entry of await entries(root)) {
    const path = join(root, entry.name);
    if (entry.isFile() && entry.name.endsWith(".jsonl")) yield path;
    if (recursive && entry.isDirectory()) yield* jsonlTree(path, true);
  }
}

function readDb(path, read) {
  let db;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true, timeout: 0 });
    return read(db);
  } catch {
    return new Map();
  } finally {
    db?.close();
  }
}

function within(path, directory) {
  const inside = relative(resolve(directory), resolve(path));
  return inside !== "" && inside !== ".." && !inside.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(inside);
}

function agyWorkspace(raw) {
  try {
    const [workspace] = JSON.parse(raw);
    if (typeof workspace === "string" && workspace) {
      try { return fileURLToPath(workspace); } catch { return workspace; }
    }
  } catch {}
  return null;
}

function descendantsOf(roots, metadata) {
  const children = Map.groupBy(metadata.entries(), ([, item]) => item.parentSessionId);
  const family = new Set(roots);
  for (const parent of family) {
    for (const [id] of children.get(parent) || []) family.add(id);
  }
  return family;
}

export function usageParsers({
  home = homedir(),
  claudeHome = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
  codexHome = process.env.CODEX_HOME || join(home, ".codex"),
  codexSqliteHome = process.env.CODEX_SQLITE_HOME || codexHome,
} = {}) {
  return {
    claude: {
      version: 1,
      parse: parseClaudeUsage,
      async *relatedFiles(roots, known) {
        const projects = new Set(known.filter((file) => roots.has(file.nativeSessionId)).map((file) =>
          file.parentSessionId ? dirname(dirname(dirname(file.path))) : dirname(file.path)));
        for (const project of projects) {
          const descendants = [...roots];
          for (const parentSessionId of descendants) {
            if (!/^[a-zA-Z0-9_-]{1,191}$/.test(parentSessionId)) continue;
            for await (const path of jsonlTree(join(project, parentSessionId, "subagents"), false)) {
              const nativeSessionId = basename(path, ".jsonl");
              if (!descendants.includes(nativeSessionId)) descendants.push(nativeSessionId);
              yield { path, nativeSessionId, parentSessionId, metadata: new Map() };
            }
          }
        }
      },
      async *files() {
        const root = join(claudeHome, "projects");
        for (const project of await entries(root)) {
          if (!project.isDirectory()) continue;
          const projectPath = join(root, project.name);
          for (const entry of await entries(projectPath)) {
            if (entry.isFile() && entry.name.endsWith(".jsonl")) {
              yield { path: join(projectPath, entry.name), nativeSessionId: basename(entry.name, ".jsonl") };
            } else if (entry.isDirectory()) {
              for await (const path of jsonlTree(join(projectPath, entry.name, "subagents"), false)) {
                yield { path, nativeSessionId: basename(path, ".jsonl"), parentSessionId: entry.name };
              }
            }
          }
        }
      },
    },
    codex: {
      version: 1,
      parse: parseCodexUsage,
      async metadata() {
        const files = (await entries(codexSqliteHome)).map((entry) => entry.name)
          .filter((name) => /^state_\d+\.sqlite$/.test(name))
          .sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
        if (!files.length) return new Map();
        return readDb(join(codexSqliteHome, files[0]), (db) => {
          const columns = new Set(db.pragma("table_info(threads)").map(({name}) => name));
          const field = (key) => columns.has(key) ? key : `NULL AS ${key}`;
          const byId = new Map(db.prepare(`SELECT id, ${field("attached_thread_parent_id")},
            ${field("cwd")}, ${field("title")}, ${field("model")}, ${field("rollout_path")} FROM threads`).all().map((row) =>
            [row.id, { parentSessionId: row.attached_thread_parent_id, title: row.title,
              workspacePath: row.cwd, rawModel: row.model, path: row.rollout_path }]));
          if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_spawn_edges'").get()) {
            for (const row of db.prepare("SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges").iterate()) {
              const child = byId.get(row.child_thread_id);
              if (child && !child.parentSessionId) child.parentSessionId = row.parent_thread_id;
            }
          }
          return byId;
        });
      },
      async *relatedFiles(roots, known) {
        const metadata = await this.metadata();
        const related = descendantsOf(roots, metadata);
        for (const file of known) {
          if (related.has(file.nativeSessionId)) yield { ...file, metadata };
        }
        for (const nativeSessionId of related) {
          const path = metadata.get(nativeSessionId)?.path;
          if (typeof path !== "string" || !path.endsWith(".jsonl") ||
              !["sessions", "archived_sessions"].some((directory) => within(path, join(codexHome, directory)))) continue;
          yield { path, nativeSessionId, metadata };
        }
      },
      async *files() {
        for (const [dir, recursive] of [["sessions", true], ["archived_sessions", false]]) {
          for await (const path of jsonlTree(join(codexHome, dir), recursive)) {
            const nativeSessionId = basename(path, ".jsonl").match(/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i)?.[1];
            yield { path, nativeSessionId: nativeSessionId || basename(path, ".jsonl") };
          }
        }
      },
    },
    agy: {
      version: 1,
      parse: parseAgyUsage,
      metadata(root) {
        return readDb(join(root, "conversation_summaries.db"), (db) => {
          const columns = new Set(db.pragma("table_info(conversation_summaries)").map(({name}) => name));
          const field = (key) => columns.has(key) ? key : `NULL AS ${key}`;
          return new Map(db.prepare(`SELECT conversation_id, ${field("parent_conversation_id")},
            ${field("title")}, ${field("workspace_uris")} FROM conversation_summaries`).all().map((row) =>
            [row.conversation_id, { parentSessionId: row.parent_conversation_id,
              title: row.title, workspacePath: agyWorkspace(row.workspace_uris) }]));
        });
      },
      async *relatedFiles(roots, known) {
        for (const name of agyRoots) {
          const root = join(home, ".gemini", name);
          const metadata = this.metadata(root);
          const selected = descendantsOf(roots, metadata);
          for (const nativeSessionId of selected) {
            if (!/^[a-zA-Z0-9_-]{1,191}$/.test(nativeSessionId) ||
                !metadata.has(nativeSessionId) && !known.some((file) => file.nativeSessionId === nativeSessionId && file.metadataRoot === root)) continue;
            yield { path: join(root, "brain", nativeSessionId, ".system_generated", "logs", "transcript.jsonl"),
              nativeSessionId, metadataRoot: root, metadata };
          }
        }
      },
      async *files() {
        for (const name of agyRoots) {
          const root = join(home, ".gemini", name);
          for (const entry of await entries(join(root, "brain"))) {
            if (!entry.isDirectory()) continue;
            yield { path: join(root, "brain", entry.name, ".system_generated", "logs", "transcript.jsonl"),
              nativeSessionId: entry.name, metadataRoot: root };
          }
        }
      },
    },
  };
}
