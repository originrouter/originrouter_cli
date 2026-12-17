import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { claudeHome, codexHome, contextError, isWithin, readBoundedFile } from "../context/staticScanner.js";
import { redactText } from "../context/tokenEstimator.js";
import { checkNativeParent, digest } from "./nativeConfig.js";

const git = promisify(execFile);
const safeSlug = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;
const notFound = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};

function skillRoots(paths) {
  const { home, workspace } = paths;
  return [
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
  }

  async list(paths) {
    const roots = skillRoots(paths);
    const shared = await verifySkillRoot(roots[0], paths).catch((error) => {
      if (error.code === "context_path_forbidden") return null;
      throw error;
    });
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
              if (!shared || root.scope !== "user" || root.harness === "shared" ||
                  dirname(actual) !== shared) continue;
              const master = active.get(actual);
              if (master) master.targets.push(root.harness);
              continue;
            }
            if (dirname(actual) !== canonicalRoot) continue;
            const copy = copies.get(path);
            if (copy && root.scope === "user" && root.harness === copy.target && shared) {
              const master = active.get(join(shared, entry.name));
              if (master?.directory === copy.source) {
                master.targets.push(root.harness);
                continue;
              }
            }
            const { description } = await metadata(path, path);
            active.set(actual, { id: digest(path), name: entry.name, scope: root.scope,
              harness: root.harness, path: join(path, "SKILL.md"), description,
              enabled: true, targets: [root.harness], directory: path });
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
      .map((row) => ({ ...row, enabled: false }));
    return [...active.values(), ...inactive];
  }

  async install(paths, input, remote) {
    if (remote) throw contextError(403, "direct_required");
    const value = typeof input.source === "string" ? input.source.trim() : "";
    if (!value || value.length > 4096) throw contextError(400, "invalid_skill_source");
    const targets = this.targets(input.targets);
    const shared = skillRoots(paths)[0];
    await verifySkillRoot(shared, paths);
    await mkdir(shared.root, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(shared.root, ".originrouter-install-"));
    try {
      let source;
      if (isAbsolute(value)) {
        source = await realpath(value);
      } else {
        if (!/^(?:https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)/.test(value) || /[\r\n]/.test(value)) {
          throw contextError(400, "invalid_skill_source");
        }
        source = join(staging, "source");
        await git("git", ["-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never",
          "clone", "--depth", "1", "--", value, source], {
          timeout: 30_000, maxBuffer: 256 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        });
      }
      const slug = input.name || (isAbsolute(value) ? source.split(/[\\/]/).at(-1) :
        value.replace(/\/$/, "").split(/[/:]/).at(-1)?.replace(/\.git$/i, ""));
      if (typeof slug !== "string" || !safeSlug.test(slug)) throw contextError(400, "invalid_skill_name");
      const destination = join(shared.root, slug);
      if (this.store.get("skills").some((entry) => entry.directory === destination) ||
          await lstat(destination).catch(notFound)) throw contextError(409, "extensions_conflict");
      await metadata(source, source);
      const copy = join(staging, "skill");
      const safeSource = await realpath(source);
      if (isWithin(safeSource, staging)) throw contextError(400, "invalid_skill_source");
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
    if (!Array.isArray(value) || value.some((name) => !["claude", "codex", "agy"].includes(name))) {
      throw contextError(400, "invalid_skill_targets");
    }
    return [...new Set(value)];
  }

  async link(paths, slug, source, target, copyFrom = source) {
    const root = skillRoots(paths).find((entry) => entry.scope === "user" && entry.harness === target);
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
    const root = skillRoots(paths).find((entry) => entry.scope === "user" && entry.harness === target);
    await verifySkillRoot(root, paths);
    const link = join(root.root, row.name);
    await this.removeLink(link, row.directory);
  }

  async change(action, paths, input, { remote }) {
    if (action === "skills.install") return this.install(paths, input, remote);
    const row = (await this.list(paths)).find((item) => item.id === input.id);
    if (!row) throw contextError(403, "context_path_forbidden");
    const root = skillRoots(paths).find((item) => item.scope === row.scope && item.harness === row.harness);
    if (!root || row.directory !== join(root.root, row.name) || !safeSlug.test(row.name)) {
      throw contextError(403, "context_path_forbidden");
    }
    await verifySkillRoot(root, paths);
    const enabled = row.enabled;
    const archiveRoot = join(this.stateDir, "disabled-skills");
    const archive = join(archiveRoot, row.id);
    if (action === "skills.delete") {
      if (remote) throw contextError(403, "direct_required");
      if (enabled) {
        for (const target of row.targets.filter((target) => target !== row.harness)) {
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
      if (!enabled || row.harness !== "shared" || row.scope !== "user") throw contextError(400, "invalid_skill_targets");
      const [target] = this.targets([input.harness]);
      if (input.enabled && !row.targets.includes(target)) await this.link(paths, row.name, row.directory, target);
      if (!input.enabled && row.targets.includes(target)) await this.unlinkTarget(paths, row, target);
      return;
    }
    if (input.enabled === enabled) return;
    if (!input.enabled) {
      checkNativeParent(archive, this.stateDir);
      await mkdir(archiveRoot, { recursive: true, mode: 0o700 });
      if (await lstat(archive).catch(notFound)) throw contextError(409, "extensions_conflict");
      const targets = row.targets.filter((target) => target !== row.harness);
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
        for (const target of row.targets.filter((target) => target !== row.harness)) {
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
