import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import { estimateTokens, redactText } from "./tokenEstimator.js";

const markdownLimit = 64 * 1024;

export function contextError(statusCode, code) {
  return Object.assign(new Error(code), { statusCode, code });
}

export function normalizeRuntime(runtime) {
  return /^agy(?:-|$)/.test(runtime || "") ? "agy" : runtime;
}

export function isWithin(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

async function candidateRealpath(path, roots) {
  const actual = await realpath(path);
  const canonicalRoots = await Promise.all(roots.map((root) => realpath(root).catch(() => null)));
  if (!canonicalRoots.some((root) => root && isWithin(root, actual))) {
    throw contextError(403, "context_path_forbidden");
  }
  return actual;
}

export async function readBoundedFile(path, roots, limit = markdownLimit) {
  const actual = await candidateRealpath(path, roots);
  const file = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const [info, verified] = await Promise.all([file.stat(), candidateRealpath(path, roots)]);
    if (!info.isFile() || actual !== verified) throw contextError(403, "context_path_forbidden");
    const buffer = Buffer.alloc(Math.min(info.size, limit));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return { content: buffer.subarray(0, offset).toString("utf8"), bytes: info.size,
      mtimeMs: info.mtimeMs, truncated: info.size > limit };
  } finally {
    await file.close();
  }
}

export const claudeHome = (home) => process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
export const codexHome = (home) => process.env.CODEX_HOME || join(home, ".codex");

async function listDirectory(path, roots) {
  try {
    const actual = await candidateRealpath(path, roots);
    return (await readdir(actual, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 256);
  } catch {
    return [];
  }
}

function nativeLocations(runtime, home, workspacePath) {
  const files = [];
  const ruleDirs = [];
  const skillDirs = [];
  const configs = [];
  const claude = claudeHome(home);
  const codex = codexHome(home);
  const agy = join(home, ".gemini", "config");
  const sharedSkills = join(home, ".agents", "skills");
  const project = workspacePath;
  if (runtime === "claude") {
    files.push([claude, "CLAUDE.md", "user"]);
    configs.push([home, ".claude.json", "user", "mcp"], [claude, "settings.json", "user", "hooks"]);
    skillDirs.push([claude, "skills", "user"]);
    if (project) {
      files.push([project, "CLAUDE.md", "project"]);
      ruleDirs.push([project, ".claude/rules", "project"]);
      skillDirs.push([project, ".claude/skills", "project"]);
      configs.push([project, ".mcp.json", "project", "mcp"], [project, ".claude/settings.json", "project", "hooks"]);
    }
  }
  if (runtime === "codex") {
    files.push([codex, "AGENTS.md", "user"]);
    configs.push([codex, "config.toml", "user", "mcp"]);
    skillDirs.push([codex, "skills", "user"]);
    if (project) {
      files.push([project, "AGENTS.md", "project"], [project, "AGENTS.override.md", "project"]);
      configs.push([project, ".codex/config.toml", "project", "mcp"]);
    }
  }
  if (runtime === "agy") {
    configs.push([agy, "mcp_config.json", "user", "mcp"], [agy, "hooks.json", "user", "hooks"]);
    skillDirs.push([join(home, ".gemini", "antigravity-cli"), "skills", "user"]);
  }
  skillDirs.push([dirname(sharedSkills), "skills", "user"]);
  if (project && runtime !== "claude") skillDirs.push([project, ".agents/skills", "project"]);
  return { files, ruleDirs, skillDirs, configs, sharedSkills };
}

async function markdown(path, root, provenance, additionalRoots = []) {
  try {
    const file = await readBoundedFile(path, [root, ...additionalRoots]);
    return { ...file, id: path, name: basename(path), path, provenance,
      estimatedTokens: estimateTokens(file.content), readable: true };
  } catch {
    return null;
  }
}

function skillDescription(content) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] || "";
  return redactText(frontmatter.match(/^description\s*:\s*(.+)$/mi)?.[1]?.trim() || "").slice(0, 320);
}

export async function scanStaticContext(runtime, workspacePath = "", { home = homedir() } = {}) {
  const { files, ruleDirs, skillDirs, configs, sharedSkills } = nativeLocations(normalizeRuntime(runtime), home, workspacePath);
  const rules = [];
  const skills = [];
  const mcpServers = [];
  const hooks = [];
  for (const [root, path, provenance] of ruleDirs) {
    for (const entry of await listDirectory(join(root, path), [root])) {
      if (entry.name.endsWith(".md")) files.push([root, join(path, entry.name), provenance]);
    }
  }
  await Promise.all([
    (async () => {
      for (const [root, name, provenance] of files) {
        const file = await markdown(join(root, name), root, provenance);
        if (file) {
          const { content, ...metadata } = file;
          rules.push(metadata);
        }
      }
    })(),
    (async () => {
      for (const [root, directory, provenance] of skillDirs) {
        for (const entry of await listDirectory(join(root, directory), [root])) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          const permitted = provenance === "user" ? [sharedSkills] : [];
          const file = await markdown(join(root, directory, entry.name, "SKILL.md"), root, provenance, permitted);
          if (file) skills.push({ name: entry.name, description: skillDescription(file.content), path: file.path, provenance });
        }
      }
    })(),
    (async () => {
      for (const [root, name, provenance, kind] of configs) {
        let data;
        try {
          const { content, truncated } = await readBoundedFile(join(root, name), [root], 1024 * 1024);
          if (truncated) continue;
          data = name.endsWith(".toml") ? parseToml(content) : JSON.parse(content);
        } catch {
          continue;
        }
        if (kind === "mcp") {
          for (const [name, value] of Object.entries(data?.mcpServers || data?.mcp_servers || {})) {
            if (!value || typeof value !== "object" || value.enabled === false) continue;
            mcpServers.push({ name: redactText(name), provenance, status: "configured",
              transport: value.url || value.httpUrl ? (value.type === "sse" ? "sse" : "http") : "stdio",
              toolCount: 0, estimatedTokens: 0, tools: [], error: null });
          }
        } else {
          for (const [event, entries] of Object.entries(data?.hooks || (name === "hooks.json" ? data : {}) || {})) {
            if (!Array.isArray(entries)) continue;
            for (const entry of entries) {
              const commands = (Array.isArray(entry?.hooks) ? entry.hooks : [entry]).map((hook) => hook?.command).filter(Boolean);
              const managed = commands.some((command) => /(?:claude|agy)-session-hook-forwarder(?:-impl)?\.cjs/.test(command));
              hooks.push({ event: redactText(event), matcher: redactText(entry?.matcher || "*"),
                provenance: managed ? "originrouter" : provenance, managed,
                summary: managed ? "OriginRouter" : redactText(commands.join(" · ")).slice(0, 250) });
            }
          }
        }
      }
    })(),
  ]);
  return { rules, skills, mcpServers, hooks };
}

export async function authorizedWorkspace(catalog, deviceId, path) {
  if (!path) return "";
  if (typeof path !== "string" || !isAbsolute(path) || path.split(/[\\/]/).includes("..")) {
    throw contextError(403, "context_path_forbidden");
  }
  const row = catalog?.getRegisteredWorkspaceWithoutFilesystem?.(path, { deviceId });
  if (!row || resolve(path) !== resolve(row.canonical_path) ||
      await realpath(resolve(path)).catch(() => "") !== resolve(row.canonical_path)) {
    throw contextError(403, "context_path_forbidden");
  }
  return row.canonical_path;
}

export async function readContextFile({ path, workspacePath, catalog, deviceId, home = homedir() }) {
  const workspace = await authorizedWorkspace(catalog, deviceId, workspacePath);
  if (typeof path !== "string" || !isAbsolute(path) || path.split(/[\\/]/).includes("..") || !path.endsWith(".md")) {
    throw contextError(403, "context_path_forbidden");
  }
  const inventories = await Promise.all(["claude", "codex", "agy"].map((runtime) => scanStaticContext(runtime, workspace, { home })));
  const row = inventories.flatMap(({ rules, skills }) => [...rules, ...skills]).find((item) => item.path === path);
  if (!row) throw contextError(403, "context_path_forbidden");
  const roots = row.provenance === "project" ? [workspace] :
    [claudeHome(home), codexHome(home), join(home, ".agents", "skills"), join(home, ".gemini", "antigravity-cli", "skills")];
  const file = await readBoundedFile(path, roots);
  return { ...file, path, content: redactText(file.content) };
}
