import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { claudeHome, codexHome, contextError, isWithin, readBoundedFile } from "../context/staticScanner.js";
import { redactText } from "../context/tokenEstimator.js";
import { checkNativeParent, digest } from "./nativeConfig.js";

const git = promisify(execFile);
const safeSlug = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;
const SOURCE_META_FILE = ".originrouter-source.json";
const EXECUTABLE_EXT = /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|ps1|bat|cmd)$/i;
const INSPECT_TTL_MS = 5 * 60 * 1000;
const MAX_INSPECT_CACHE_ENTRIES = 8;
const notFound = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};

export function normalizeSkillSource(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > 4096 || /[\r\n]/.test(value)) {
    throw contextError(400, "invalid_skill_source");
  }
  if (isAbsolute(value)) {
    return { kind: "local", locator: value, localPath: value, repoUrl: null, ref: null, subpath: "" };
  }
  const ghTree = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/tree\/([^/]+)(?:\/(.+))?$/i.exec(value);
  if (ghTree) {
    const [, owner, repo, ref, sub = ""] = ghTree;
    const cleanRepo = repo.replace(/\.git$/i, "");
    const cleanSub = sub.replace(/^\/+|\/+$/g, "");
    return {
      kind: "git",
      locator: cleanSub ? `${owner}/${cleanRepo}/${cleanSub}` : `${owner}/${cleanRepo}`,
      repoUrl: `https://github.com/${owner}/${cleanRepo}.git`,
      ref,
      subpath: cleanSub,
      localPath: null,
    };
  }
  if (/^(?:https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)/.test(value)) {
    return {
      kind: "git",
      locator: value,
      repoUrl: value,
      ref: null,
      subpath: "",
      localPath: null,
    };
  }
  // Shorthand: owner/repo or owner/repo/subpath
  const short = /^([\w.-]+)\/([\w.-]+)(?:\/(.+))?$/.exec(value);
  if (short) {
    const [, owner, repo, sub = ""] = short;
    const cleanRepo = repo.replace(/\.git$/i, "");
    const cleanSub = sub.replace(/^\/+|\/+$/g, "");
    if (cleanSub.split("/").some((seg) => seg === ".." || seg === ".")) {
      throw contextError(400, "invalid_skill_source");
    }
    return {
      kind: "git",
      locator: cleanSub ? `${owner}/${cleanRepo}/${cleanSub}` : `${owner}/${cleanRepo}`,
      repoUrl: `https://github.com/${owner}/${cleanRepo}.git`,
      ref: null,
      subpath: cleanSub,
      localPath: null,
    };
  }
  throw contextError(400, "invalid_skill_source");
}

async function scanSkillFiles(rootDir) {
  const files = [];
  const executableFiles = [];
  let remaining = 2048;
  async function visit(dir) {
    const entries = (await readdir(dir, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === SOURCE_META_FILE) continue;
      if (--remaining < 0) return;
      const full = join(dir, entry.name);
      const rel = relative(rootDir, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile()) {
        files.push(rel);
        const info = await lstat(full).catch(() => null);
        const execBit = info ? (info.mode & 0o111) !== 0 : false;
        if (EXECUTABLE_EXT.test(entry.name) || execBit) {
          executableFiles.push(rel);
        }
      }
    }
  }
  await visit(rootDir);
  return { files, executableFiles };
}

async function readSourceMeta(directory) {
  try {
    const raw = await readFile(join(directory, SOURCE_META_FILE), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

const harnesses = ["claude", "codex", "agy"];
const nativeTargetsFor = (row) => row.harness === "shared" ? ["codex", "agy"] : [];
const linkedTargetsFor = (row) => row.linkedTargets ??
  row.targets.filter((target) => target !== row.harness && harnesses.includes(target));

function assertProjectRoot(root, paths) {
  if (root.scope === "project") checkNativeParent(join(root.root, "SKILL.md"), paths.workspace);
}

async function verifySkillRoot(root, paths) {
  assertProjectRoot(root, paths);
  const actual = await realpath(root.root).catch(notFound);
  if (actual) {
    let parent = dirname(root.root);
    while (true) {
      const parentPath = await realpath(parent).catch(notFound);
      if (parentPath) {
        if (actual !== join(parentPath, relative(parent, root.root))) {
          throw contextError(403, "context_path_forbidden");
        }
        break;
      }
      const next = dirname(parent);
      if (next === parent) break;
      parent = next;
    }
  }
  return actual;
}

async function metadata(path, allowedRoot) {
  const { content } = await readBoundedFile(join(path, "SKILL.md"), [allowedRoot]);
  const YAML = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] || "";
  return { description: redactText(YAML.match(/^description:[ \t]*(.*)$/mi)?.[1]).slice(0, 320) };
}

async function skillCopyDigest(directory) {
  const hash = createHash("sha256");
  let remaining = 64 * 1024 * 1024;
  let entriesRemaining = 4096;
  async function visit(parent) {
    const entries = (await readdir(parent, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (--entriesRemaining < 0) throw contextError(400, "skill_copy_too_large");
      const path = join(parent, entry.name);
      hash.update(JSON.stringify([relative(directory, path), entry.isDirectory()]));
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile()) {
        const file = await lstat(path);
        remaining -= file.size;
        if (remaining < 0) throw contextError(400, "skill_copy_too_large");
        hash.update(await readFile(path));
      } else {
        throw contextError(403, "context_path_forbidden");
      }
    }
  }
  await visit(directory);
  return hash.digest("base64url");
}

export class SkillManager {
  constructor(store, stateDir) {
    this.store = store;
    this.stateDir = stateDir;
    this.inspectCache = new Map();
  }

  async _pruneExpiredInspections() {
    const now = Date.now();
    for (const [token, entry] of this.inspectCache.entries()) {
      if (entry.expiresAt <= now) {
        this.inspectCache.delete(token);
        await rm(entry.staging, { recursive: true, force: true }).catch(() => {});
      }
    }
    while (this.inspectCache.size > MAX_INSPECT_CACHE_ENTRIES) {
      const oldestKey = this.inspectCache.keys().next().value;
      const oldest = this.inspectCache.get(oldestKey);
      this.inspectCache.delete(oldestKey);
      if (oldest?.staging) {
        await rm(oldest.staging, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  skillRoots(paths) {
    const { home, workspace } = paths;
    return [
      { root: join(this.stateDir, "managed-skills"), scope: "user", harness: "managed" },
      { root: join(home, ".agents", "skills"), scope: "user", harness: "shared" },
      { root: join(claudeHome(home), "skills"), scope: "user", harness: "claude" },
      { root: join(codexHome(home), "skills"), scope: "user", harness: "codex" },
      { root: join(home, ".gemini", "antigravity-cli", "skills"), scope: "user", harness: "agy" },
      ...(workspace ? [
        { root: join(workspace, ".agents", "skills"), scope: "project", harness: "shared" },
        { root: join(workspace, ".claude", "skills"), scope: "project", harness: "claude" },
      ] : []),
    ];
  }

  async list(paths) {
    const roots = this.skillRoots(paths);
    const active = new Map();
    const copies = new Map(this.store.get("skillCopies").map((record) => [record.path, record]));
    for (const root of roots) {
      try {
        const canonicalRoot = await verifySkillRoot(root, paths);
        if (!canonicalRoot) continue;
        const entries = await readdir(root.root, { withFileTypes: true });
        for (const entry of entries.slice(0, 512)) {
          if (!safeSlug.test(entry.name) || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
          const path = join(root.root, entry.name);
          try {
            const actual = await realpath(path);
            if (entry.isSymbolicLink()) {
              if (root.scope !== "user" || !harnesses.includes(root.harness)) continue;
              const master = active.get(actual);
              if (master?.scope === "user" && master.name === entry.name &&
                  ["managed", "shared"].includes(master.harness)) {
                master.linkedTargets.push(root.harness);
              }
              continue;
            }
            if (dirname(actual) !== canonicalRoot) continue;
            const copy = copies.get(path);
            if (copy && root.scope === "user" && root.harness === copy.target) {
              const master = active.get(await realpath(copy.source).catch(notFound));
              if (master?.directory === copy.source && ["managed", "shared"].includes(master.harness)) {
                master.linkedTargets.push(root.harness);
                continue;
              }
            }
            const { description } = await metadata(path, path);
            const sourceMeta = await readSourceMeta(path);
            const { executableFiles } = await scanSkillFiles(path).catch(() => ({ executableFiles: [] }));
            active.set(actual, { id: digest(path), name: entry.name, scope: root.scope,
              harness: root.harness, path: join(path, "SKILL.md"), description,
              enabled: true, linkedTargets: [], directory: path,
              source: sourceMeta,
              hasScripts: executableFiles.length > 0,
              scriptFiles: executableFiles,
              updatable: Boolean(root.harness === "managed" && sourceMeta?.kind === "git" && sourceMeta?.repoUrl),
            });
          } catch (error) {
            if (!["ENOENT", "context_path_forbidden"].includes(error.code)) throw error;
          }
        }
      } catch (error) {
        if (!["ENOENT", "context_path_forbidden"].includes(error.code)) throw error;
      }
    }
    const inactive = this.store.get("skills").filter((row) =>
      ![...active.values()].some((item) => item.id === row.id) &&
      (row.scope === "user" || row.workspace === paths.workspace))
      .map((row) => ({ ...row, linkedTargets: linkedTargetsFor(row), enabled: false }));
    return [...active.values(), ...inactive].map((row) => {
      const nativeTargets = nativeTargetsFor(row);
      return { ...row, managedStore: row.harness === "managed", nativeTargets,
        targets: [...new Set([
          ...(harnesses.includes(row.harness) ? [row.harness] : []),
          ...row.linkedTargets,
          ...nativeTargets,
        ])] };
    });
  }

  async _checkoutSource(normalized, staging, { allowLocalGit = false } = {}) {
    if (normalized.kind === "local") {
      const resolved = await realpath(normalized.localPath);
      return {
        skillDir: resolved,
        repoUrl: null,
        ref: null,
        commit: null,
        subpath: "",
      };
    }
    const repoDir = join(staging, "repo");
    const cloneArgs = [
      ...(allowLocalGit ? [] : ["-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never"]),
      "clone",
      "--depth",
      "1",
      ...(normalized.ref ? ["--branch", normalized.ref] : []),
      "--",
      normalized.repoUrl,
      repoDir,
    ];
    await git("git", cloneArgs, {
      timeout: 30_000,
      maxBuffer: 512 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const commit = (await git("git", ["-C", repoDir, "rev-parse", "HEAD"], { timeout: 5000 })
      .then((r) => r.stdout.trim())
      .catch(() => "")) || null;
    const branch = normalized.ref || (await git("git", ["-C", repoDir, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: 5000 })
      .then((r) => r.stdout.trim())
      .catch(() => "main")) || "main";
    let skillDir = repoDir;
    if (normalized.subpath) {
      skillDir = resolve(repoDir, normalized.subpath);
      if (!isWithin(skillDir, repoDir)) throw contextError(403, "context_path_forbidden");
    }
    return {
      skillDir,
      repoUrl: normalized.repoUrl,
      ref: branch,
      commit,
      subpath: normalized.subpath,
    };
  }

  _guessSlug(inputName, normalized, skillDir) {
    if (typeof inputName === "string" && inputName.trim()) {
      const slug = inputName.trim();
      if (!safeSlug.test(slug)) throw contextError(400, "invalid_skill_name");
      return slug;
    }
    const candidate = normalized.subpath
      ? normalized.subpath.split("/").at(-1)
      : normalized.kind === "local"
      ? skillDir.split(/[\\/]/).at(-1)
      : normalized.locator.replace(/\/$/, "").split(/[/:]/).at(-1)?.replace(/\.git$/i, "");
    if (typeof candidate !== "string" || !safeSlug.test(candidate)) {
      throw contextError(400, "invalid_skill_name");
    }
    return candidate;
  }

  async inspect(paths, input, { remote = false } = {}) {
    await this._pruneExpiredInspections();
    const normalized = normalizeSkillSource(input.source);
    if (remote && normalized.kind === "local") throw contextError(403, "direct_required");
    const [managed] = this.skillRoots(paths);
    await verifySkillRoot(managed, paths);
    await mkdir(managed.root, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(managed.root, ".originrouter-inspect-"));
    try {
      const checked = await this._checkoutSource(normalized, staging);
      const safeSource = await realpath(checked.skillDir);
      const { content, truncated } = await readBoundedFile(
        join(safeSource, "SKILL.md"),
        [safeSource],
        64 * 1024,
      );
      const { files, executableFiles } = await scanSkillFiles(safeSource);
      const resolvedName = this._guessSlug(input.name, normalized, safeSource);
      const destination = join(managed.root, resolvedName);
      const alreadyInstalled = Boolean(
        this.store.get("skills").some((entry) => entry.scope === "user" && entry.name === resolvedName)
        || await lstat(destination).catch(notFound),
      );
      const inspectToken = `ins_${randomBytes(12).toString("hex")}`;
      this.inspectCache.set(inspectToken, {
        staging,
        skillDir: safeSource,
        resolvedName,
        normalized,
        repoUrl: checked.repoUrl,
        ref: checked.ref,
        commit: checked.commit,
        subpath: checked.subpath,
        expiresAt: Date.now() + INSPECT_TTL_MS,
      });
      await this._pruneExpiredInspections();
      return {
        resolvedName,
        sourceKind: normalized.kind,
        locator: normalized.locator,
        repoUrl: checked.repoUrl,
        ref: checked.ref,
        commit: checked.commit,
        subpath: checked.subpath,
        skillMdPreview: redactText(content),
        truncated: Boolean(truncated),
        files,
        executableFiles,
        riskLevel: executableFiles.length > 0 ? "medium" : "low",
        inspectToken,
        alreadyInstalled,
      };
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async read(paths, input) {
    const row = (await this.list(paths)).find((item) => item.id === input.id);
    if (!row) throw contextError(404, "skill_not_found");
    const targetDir = row.enabled ? row.directory : join(this.stateDir, "disabled-skills", row.id);
    const safeDir = await realpath(targetDir);
    const { content, truncated } = await readBoundedFile(
      join(safeDir, "SKILL.md"),
      [safeDir],
      64 * 1024,
    );
    const { files, executableFiles } = await scanSkillFiles(safeDir);
    const source = await readSourceMeta(safeDir);
    return {
      id: row.id,
      name: row.name,
      content: redactText(content),
      truncated: Boolean(truncated),
      files,
      executableFiles,
      source,
    };
  }

  async checkUpdates(paths, input = {}) {
    const all = await this.list(paths);
    const targets = all.filter((row) =>
      row.managedStore && row.source?.kind === "git" && row.source?.repoUrl
      && (!input.id || row.id === input.id),
    );
    const updates = [];
    for (const row of targets) {
      const ref = row.source.ref || "HEAD";
      try {
        const out = await git("git", [
          "-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never",
          "ls-remote", row.source.repoUrl, ref === "HEAD" ? "HEAD" : `refs/heads/${ref}`,
        ], { timeout: 15_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
        const line = out.stdout.trim().split("\n").find(Boolean) || "";
        const latestCommit = line.split(/\s+/)[0] || null;
        updates.push({
          id: row.id,
          name: row.name,
          currentCommit: row.source.commit || null,
          latestCommit,
          updateAvailable: Boolean(latestCommit && row.source.commit && latestCommit !== row.source.commit),
        });
      } catch (error) {
        updates.push({
          id: row.id,
          name: row.name,
          currentCommit: row.source.commit || null,
          latestCommit: null,
          updateAvailable: false,
          error: error?.message || "check_failed",
        });
      }
    }
    return { updates };
  }

  async update(paths, input) {
    const row = (await this.list(paths)).find((item) => item.id === input.id);
    if (!row || !row.managedStore || !row.enabled) throw contextError(404, "skill_not_found");
    const sourceMeta = row.source;
    if (!sourceMeta || sourceMeta.kind !== "git" || !sourceMeta.repoUrl) {
      throw contextError(400, "skill_not_updatable");
    }
    const [managed] = this.skillRoots(paths);
    await verifySkillRoot(managed, paths);
    const staging = await mkdtemp(join(managed.root, ".originrouter-update-"));
    const backup = join(managed.root, `.originrouter-bak-${row.name}-${Date.now()}`);
    try {
      const checked = await this._checkoutSource({
        kind: "git",
        locator: sourceMeta.locator || sourceMeta.repoUrl,
        repoUrl: sourceMeta.repoUrl,
        ref: sourceMeta.ref || null,
        subpath: sourceMeta.subpath || "",
        localPath: null,
      }, staging);
      const safeSource = await realpath(checked.skillDir);
      await metadata(safeSource, safeSource);
      const copy = join(staging, "skill");
      await cp(safeSource, copy, {
        recursive: true,
        errorOnExist: true,
        force: false,
        filter: async (item) => {
          if (item.split(/[\\/]/).at(-1) === ".git") return false;
          const info = await lstat(item);
          if (info.isSymbolicLink() || !(info.isDirectory() || info.isFile())) {
            throw contextError(403, "context_path_forbidden");
          }
          return true;
        },
      });
      const now = new Date().toISOString();
      await writeFile(
        join(copy, SOURCE_META_FILE),
        JSON.stringify({
          ...sourceMeta,
          commit: checked.commit || sourceMeta.commit,
          ref: checked.ref || sourceMeta.ref,
          updatedAt: now,
        }, null, 2) + "\n",
        { mode: 0o600 },
      );
      await rename(row.directory, backup);
      try {
        await rename(copy, row.directory);
      } catch (err) {
        await rename(backup, row.directory).catch(() => {});
        throw err;
      }
      await rm(backup, { recursive: true, force: true }).catch(() => {});
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  async install(paths, input, remote) {
    await this._pruneExpiredInspections();
    const targets = this.targets(input.targets);
    const [managed, ...roots] = this.skillRoots(paths);
    await verifySkillRoot(managed, paths);
    await mkdir(managed.root, { recursive: true, mode: 0o700 });

    const token = typeof input.inspectToken === "string" ? input.inspectToken.trim() : "";
    let cached = null;
    if (token) {
      cached = this.inspectCache.get(token) || null;
      if (!cached) throw contextError(400, "invalid_inspect_token");
      this.inspectCache.delete(token);
    }

    const staging = cached ? cached.staging : await mkdtemp(join(managed.root, ".originrouter-install-"));
    try {
      let safeSource;
      let slug;
      let sourceMeta = null;
      if (cached) {
        safeSource = cached.skillDir;
        slug = input.name ? this._guessSlug(input.name, cached.normalized, safeSource) : cached.resolvedName;
        const now = new Date().toISOString();
        sourceMeta = {
          kind: cached.normalized.kind,
          locator: cached.normalized.locator,
          repoUrl: cached.repoUrl,
          ref: cached.ref,
          commit: cached.commit,
          subpath: cached.subpath,
          installedAt: now,
          updatedAt: now,
        };
      } else {
        const normalized = normalizeSkillSource(input.source);
        if (remote && normalized.kind === "local") throw contextError(403, "direct_required");
        const checked = await this._checkoutSource(normalized, staging);
        safeSource = await realpath(checked.skillDir);
        slug = this._guessSlug(input.name, normalized, safeSource);
        const now = new Date().toISOString();
        sourceMeta = {
          kind: normalized.kind,
          locator: normalized.locator,
          repoUrl: checked.repoUrl,
          ref: checked.ref,
          commit: checked.commit,
          subpath: checked.subpath,
          installedAt: now,
          updatedAt: now,
        };
      }

      const destination = join(managed.root, slug);
      if (this.store.get("skills").some((entry) => entry.scope === "user" && entry.name === slug) ||
          await lstat(destination).catch(notFound)) throw contextError(409, "extensions_conflict");
      for (const root of roots.filter((root) => root.scope === "user" && targets.includes(root.harness))) {
        await verifySkillRoot(root, paths);
        if (await lstat(join(root.root, slug)).catch(notFound)) throw contextError(409, "extensions_conflict");
      }
      await metadata(safeSource, safeSource);
      const copy = join(staging, "skill");
      await cp(safeSource, copy, { recursive: true, errorOnExist: true, force: false,
        filter: async (item) => {
          if (item.split(/[\\/]/).at(-1) === ".git") return false;
          const info = await lstat(item);
          if (info.isSymbolicLink() || !(info.isDirectory() || info.isFile())) {
            throw contextError(403, "context_path_forbidden");
          }
          return true;
        },
      });
      if (sourceMeta) {
        await writeFile(
          join(copy, SOURCE_META_FILE),
          JSON.stringify(sourceMeta, null, 2) + "\n",
          { mode: 0o600 },
        );
      }
      const links = [];
      try {
        for (const target of targets) links.push(await this.link(paths, slug, destination, target, copy));
        await rename(copy, destination);
      } catch (error) {
        await Promise.all(links.map((path) => this.removeLink(path).catch(() => {})));
        throw error;
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  targets(value) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((name) => !harnesses.includes(name))) {
      throw contextError(400, "invalid_skill_targets");
    }
    return [...new Set(value)];
  }

  async link(paths, slug, source, target, copyFrom = source) {
    const root = this.skillRoots(paths).find((entry) => entry.scope === "user" && entry.harness === target);
    if (!root) throw contextError(400, "invalid_skill_targets");
    await verifySkillRoot(root, paths);
    await mkdir(root.root, { recursive: true, mode: 0o700 });
    const path = join(root.root, slug);
    if (await lstat(path).catch(notFound)) throw contextError(409, "extensions_conflict");
    try {
      await symlink(source, path, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "ENOSYS"].includes(error.code)) throw error;
      const checksum = await skillCopyDigest(copyFrom);
      const staging = await mkdtemp(join(root.root, ".originrouter-skill-copy-"));
      try {
        const output = join(staging, "skill");
        await cp(copyFrom, output, { recursive: true, force: false, errorOnExist: true });
        await rename(output, path);
        try {
          this.store.update("skillCopies", path, { path, source, target, checksum });
        } catch (error) {
          await rm(path, { recursive: true, force: true });
          throw error;
        }
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
    return path;
  }

  async removeLink(path, expectedSource) {
    const copy = this.store.get("skillCopies").find((record) => record.path === path);
    if (copy) {
      if ((expectedSource && copy.source !== expectedSource) || !(await lstat(path)).isDirectory() ||
          await skillCopyDigest(path) !== copy.checksum) {
        throw contextError(409, "extensions_conflict");
      }
      await rm(path, { recursive: true, force: false });
      this.store.update("skillCopies", path, null);
      return;
    }
    const source = await readlink(path);
    if (expectedSource && resolve(dirname(path), source) !== expectedSource) {
      throw contextError(403, "context_path_forbidden");
    }
    await unlink(path);
  }

  async unlinkTarget(paths, row, target) {
    const root = this.skillRoots(paths).find((entry) => entry.scope === "user" && entry.harness === target);
    await verifySkillRoot(root, paths);
    const link = join(root.root, row.name);
    await this.removeLink(link, row.directory);
  }

  async change(action, paths, input, { remote }) {
    if (action === "skills.install") return this.install(paths, input, remote);
    const row = (await this.list(paths)).find((item) => item.id === input.id);
    if (!row) throw contextError(403, "context_path_forbidden");
    const root = this.skillRoots(paths).find((item) => item.scope === row.scope && item.harness === row.harness);
    if (!root || row.directory !== join(root.root, row.name) || !safeSlug.test(row.name)) {
      throw contextError(403, "context_path_forbidden");
    }
    await verifySkillRoot(root, paths);
    const enabled = row.enabled;
    const archiveRoot = join(this.stateDir, "disabled-skills");
    const archive = join(archiveRoot, row.id);
    if (action === "skills.delete") {
      if (enabled) {
        for (const target of row.linkedTargets) {
          await this.unlinkTarget(paths, row, target);
        }
      }
      const target = enabled ? row.directory : archive;
      if (!enabled) checkNativeParent(archive, this.stateDir);
      if (!(await lstat(target)).isDirectory() ||
          await realpath(target) !== join(await realpath(dirname(target)), enabled ? row.name : row.id)) {
        throw contextError(403, "context_path_forbidden");
      }
      await rm(target, { recursive: true, force: false });
      this.store.update("skills", row.id, null);
      return;
    }
    if (action !== "skills.target" || typeof input.enabled !== "boolean") throw contextError(400, "invalid_skill_request");
    if (input.harness) {
      const [target] = this.targets([input.harness]);
      if (row.nativeTargets.includes(target)) throw contextError(400, "native_shared_target");
      if (!enabled || !["managed", "shared"].includes(row.harness) || row.scope !== "user") {
        throw contextError(400, "invalid_skill_targets");
      }
      if (input.enabled && !row.targets.includes(target)) await this.link(paths, row.name, row.directory, target);
      if (!input.enabled && row.targets.includes(target)) await this.unlinkTarget(paths, row, target);
      return;
    }
    if (input.enabled === enabled) return;
    if (!input.enabled) {
      checkNativeParent(archive, this.stateDir);
      await mkdir(archiveRoot, { recursive: true, mode: 0o700 });
      if (await lstat(archive).catch(notFound)) throw contextError(409, "extensions_conflict");
      const targets = row.linkedTargets;
      const removed = [];
      this.store.update("skills", row.id, { ...row, workspace: row.scope === "project" ? paths.workspace : "" });
      try {
        for (const target of targets) {
          await this.unlinkTarget(paths, row, target);
          removed.push(target);
        }
        await rename(row.directory, archive);
      } catch (error) {
        for (const target of removed) await this.link(paths, row.name, row.directory, target);
        this.store.update("skills", row.id, null);
        throw error;
      }
    } else {
      checkNativeParent(archive, this.stateDir);
      if (!(await lstat(archive)).isDirectory() || await lstat(row.directory).catch(notFound)) {
        throw contextError(409, "extensions_conflict");
      }
      await mkdir(root.root, { recursive: true, mode: 0o700 });
      const links = [];
      try {
        for (const target of row.linkedTargets) {
          links.push(await this.link(paths, row.name, row.directory, target, archive));
        }
        await rename(archive, row.directory);
      } catch (error) {
        await Promise.all(links.map((path) => this.removeLink(path).catch(() => {})));
        throw error;
      }
      this.store.update("skills", row.id, null);
    }
  }
}
