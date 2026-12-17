import { realpath, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { claudeHome, codexHome, contextError, readBoundedFile } from "../context/staticScanner.js";
import { estimateTokens, redactText } from "../context/tokenEstimator.js";
import { checkNativeParent, readNativeFile, writeNativeFile } from "./nativeConfig.js";

function locations({ home, workspace }) {
  return [
    { path: join(claudeHome(home), "CLAUDE.md"), root: claudeHome(home), scope: "user", harness: "claude" },
    { path: join(codexHome(home), "AGENTS.md"), root: codexHome(home), scope: "user", harness: "codex" },
    ...(workspace ? [
      { path: join(workspace, "CLAUDE.md"), root: workspace, scope: "project", harness: "claude" },
      ...["AGENTS.md", "AGENTS.override.md"].map((name) => ({
        path: join(workspace, name), root: workspace, scope: "project", harness: "codex",
      })),
    ] : []),
  ];
}

async function rulePaths(paths) {
  const list = locations(paths);
  if (paths.workspace) {
    const root = join(paths.workspace, ".claude", "rules");
    try {
      checkNativeParent(join(root, "placeholder.md"), paths.workspace);
      const entries = await readdir(root, { withFileTypes: true });
      for (const entry of entries.slice(0, 256)) {
        if (entry.isFile() && entry.name.endsWith(".md")) list.push({
          path: join(root, entry.name), root, scope: "project", harness: "claude",
        });
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return list;
}

async function readRule(row) {
  const actual = await realpath(row.path);
  const root = await realpath(row.root);
  // The names in the list are the writable documents. A symlink to another
  // file cannot turn an approved name into a new read or write capability.
  if (actual !== join(root, basename(row.path)) || dirname(actual) !== root) {
    throw contextError(403, "context_path_forbidden");
  }
  return readBoundedFile(row.path, [row.root]);
}

export async function inventoryRules(paths) {
  const entries = await rulePaths(paths);
  const rules = [];
  for (const entry of entries) {
    try {
      if (entry.scope === "project") checkNativeParent(entry.path, paths.workspace);
      const { mtimeMs, bytes, content, truncated } = await readRule(entry);
      rules.push({ path: entry.path, name: basename(entry.path), scope: entry.scope, harness: entry.harness,
        bytes, mtimeMs, estimatedTokens: estimateTokens(content), truncated, readable: true });
    } catch (error) {
      if (!["ENOENT", "context_path_forbidden"].includes(error.code)) throw error;
    }
  }
  const has = (name) => rules.some((rule) => rule.path === join(paths.workspace, name));
  const canLink = paths.workspace && (has("CLAUDE.md") !== has("AGENTS.md"));
  return { rules, ruleLinkSource: canLink ? (has("CLAUDE.md") ? "CLAUDE.md" : "AGENTS.md") : null };
}

export async function accessRule(action, paths, input, { remote }) {
  if (action !== "rules.get" && remote) throw contextError(403, "direct_required");
  if (action === "rules.link") {
    if (!paths.workspace) throw contextError(403, "context_path_forbidden");
    const { ruleLinkSource } = await inventoryRules(paths);
    if (!ruleLinkSource) throw contextError(409, "extensions_conflict");
    const name = ruleLinkSource === "CLAUDE.md" ? "AGENTS.md" : "CLAUDE.md";
    const path = join(paths.workspace, name);
    if (readNativeFile(path) != null) throw contextError(409, "extensions_conflict");
    writeNativeFile(path, null, `@${ruleLinkSource}\n`);
    return { path, name };
  }
  if (typeof input.path !== "string" || !isAbsolute(input.path) || resolve(input.path) !== input.path) {
    throw contextError(403, "context_path_forbidden");
  }
  const entry = (await rulePaths(paths)).find(({ path }) => path === input.path);
  if (!entry) throw contextError(403, "context_path_forbidden");
  if (entry.scope === "project") checkNativeParent(entry.path, paths.workspace);
  const file = await readRule(entry).catch((error) => {
    if (error.code === "ENOENT") throw contextError(404, "rule_unavailable");
    throw error;
  });
  const content = redactText(file.content);
  if (action === "rules.get") return { ...file, path: entry.path, content, redacted: content !== file.content };
  if (action !== "rules.set") throw contextError(404, "unsupported");
  if (file.mtimeMs !== input.mtimeMs) throw contextError(409, "extensions_conflict");
  if (file.truncated || content !== file.content) throw contextError(403, "rule_read_only");
  if (typeof input.content !== "string" || Buffer.byteLength(input.content) > 64 * 1024) {
    throw contextError(400, "invalid_rule_content");
  }
  if (file.content !== readNativeFile(entry.path)) throw contextError(409, "extensions_conflict");
  writeNativeFile(entry.path, file.content, input.content);
  const saved = await readRule(entry);
  const sanitized = redactText(saved.content);
  return { ...saved, path: entry.path, content: sanitized, redacted: sanitized !== saved.content };
}
