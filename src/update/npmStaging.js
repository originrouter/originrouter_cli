import { randomBytes } from "node:crypto";
import {
  chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, statSync, symlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { atomicWriteFileSync, renameSyncWithWindowsRetry } from "../utils/atomicFile.js";
import { defaultSmokeTestSlot, readPackageVersionAt, removeDirBestEffort } from "./managedSlots.js";
import { compareSemver } from "./semver.js";

export const NPM_STAGE_PREFIX = ".or-s-";
export const NPM_BACKUP_PREFIX = ".or-b-";
export const NPM_UPDATE_LOCK = ".or-update.lock";
const RETIRED_CLI = /^\.cli-[A-Za-z0-9]{6,}$/;
const RETIRED_BIN = /^\.((?:originrouter|or)(?:\.(?:cmd|ps1))?)-[A-Za-z0-9]{6,}$/;
const WINDOWS_DIR_RENAME_DELAYS_MS = [50, 100, 250, 500];
const CLI_SUBPATH = ["node_modules", "@originrouter", "cli"];
const DEFAULT_BINS = { originrouter: "bin/originrouter.js", or: "bin/originrouter.js" };

function packageDir(context) {
  return context.package_json_path ? dirname(context.package_json_path) : context.package_root;
}

function isScopedCli(dir) {
  return Boolean(dir && basename(dir) === "cli" && basename(dirname(dir)) === "@originrouter"
    && basename(dirname(dirname(dir))) === "node_modules");
}

export function canUseStagedNpmUpdate(context) {
  return context?.method === "npm" && !context.linked && context.writable === true
    && typeof context.npm_prefix === "string" && Boolean(context.npm_prefix)
    && typeof context.package_root === "string" && Boolean(context.package_root)
    && isScopedCli(packageDir(context));
}

function stagedSubpath(platform) {
  return platform === "win32" ? join(...CLI_SUBPATH) : join("lib", ...CLI_SUBPATH);
}

export function resolveNpmStagePaths(context, currentPlatform = process.platform) {
  const dir = packageDir(context);
  if (!isScopedCli(dir) || context.linked) return null;
  const liveCliDir = resolve(dir);
  const binDir = context.bin_dir || (context.npm_prefix
    ? currentPlatform === "win32" ? context.npm_prefix : join(context.npm_prefix, "bin")
    : null);
  return { liveCliDir, scopeDir: dirname(liveCliDir), binDir, stagedCliSubpath: stagedSubpath(currentPlatform) };
}

function statEntry(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function list(dir) {
  if (!dir) return [];
  try { return readdirSync(dir); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [];
  }
}

function temporaryPath(dir, prefix) {
  let path;
  do { path = join(dir, prefix + randomBytes(3).toString("hex")); } while (statEntry(path));
  return path;
}

export function createNpmStagingDir(scopeDir) {
  mkdirSync(scopeDir, { recursive: true });
  const stageDir = temporaryPath(scopeDir, NPM_STAGE_PREFIX);
  mkdirSync(stageDir);
  return stageDir;
}

function isBackup(name) {
  return name.startsWith(NPM_BACKUP_PREFIX) || RETIRED_CLI.test(name);
}

function intactVersion(dir) {
  const entry = statSync(join(dir, "bin", "originrouter.js"), { throwIfNoEntry: false });
  return entry?.isFile() ? readPackageVersionAt(dir) : null;
}

function removeArtifact(path) {
  // lstat also sees dangling retired symlinks.
  try {
    rmSync(path, { force: true, recursive: true });
    return true;
  } catch { return false; }
}

export function cleanupStaleNpmUpdateDirs(scopeDir, { binDir = null, currentPlatform = process.platform } = {}) {
  const liveCliDir = join(scopeDir, "cli");
  const { restored } = restoreInstall({ liveCliDir, scopeDir, binDir, currentPlatform });
  const complete = Boolean(intactVersion(liveCliDir));
  const scopeArtifacts = list(scopeDir)
    .filter((name) => name.startsWith(NPM_STAGE_PREFIX) || (complete && isBackup(name)))
    .map((name) => join(scopeDir, name));
  const binArtifacts = list(binDir)
    .filter((name) => complete && RETIRED_BIN.test(name) && statEntry(join(binDir, name.match(RETIRED_BIN)[1])))
    .map((name) => join(binDir, name));
  return { removed: [...scopeArtifacts, ...binArtifacts].filter(removeArtifact), restored };
}

export function restoreNpmRetiredInstall(context, { currentPlatform = process.platform } = {}) {
  const paths = context?.method === "npm" && resolveNpmStagePaths(context, currentPlatform);
  return paths ? restoreInstall({ ...paths, currentPlatform }) : { restored: false };
}

function restoreInstall({ liveCliDir, scopeDir, binDir, currentPlatform }) {
  const version = intactVersion(liveCliDir);
  if (version) {
    const from = restoreRetiredBins(binDir, currentPlatform);
    return from ? { restored: true, version, from } : { restored: false };
  }
  const backups = list(scopeDir).filter(isBackup).map((name) => join(scopeDir, name))
    .filter((path) => statEntry(path)?.isDirectory() && intactVersion(path))
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
  const from = backups[0];
  if (!from) return { restored: false };
  const rename = (source, target) => renameSyncWithWindowsRetry(source, target, {
    currentPlatform, delaysMs: WINDOWS_DIR_RENAME_DELAYS_MS,
  });
  let damaged = null;
  const changed = [];
  let movedBackup = false;
  try {
    if (statEntry(liveCliDir)) {
      damaged = temporaryPath(scopeDir, NPM_BACKUP_PREFIX);
      rename(liveCliDir, damaged);
    }
    rename(from, liveCliDir);
    movedBackup = true;
    if (binDir && currentPlatform === "win32") {
      restoreRetiredBins(binDir, currentPlatform);
    } else if (binDir) {
      applyShims(planShims(null, liveCliDir, liveCliDir, binDir, currentPlatform), changed, { currentPlatform });
    }
  } catch (error) {
    rollbackShims(changed, { currentPlatform });
    try {
      if (movedBackup) rename(liveCliDir, from);
      if (damaged) rename(damaged, liveCliDir);
    } catch {}
    throw error;
  }
  removeDirBestEffort(damaged);
  return { restored: true, version: intactVersion(liveCliDir), from };
}

function restoreRetiredBins(binDir, currentPlatform) {
  let restored = null;
  for (const name of list(binDir)) {
    const binName = name.match(RETIRED_BIN)?.[1];
    if (!binName) continue;
    const path = join(binDir, binName);
    if (!statEntry(path)) {
      const source = join(binDir, name);
      renameSyncWithWindowsRetry(source, path, { currentPlatform });
      restored ||= source;
    }
  }
  return restored;
}

export function verifyStagedNpmPackage(stageDir, {
  expectedVersion, currentPlatform = process.platform, archName = process.arch, execPath, timeoutMs,
  smokeTestFn = currentPlatform === process.platform ? defaultSmokeTestSlot : null,
  integrityCheckFn, env, loadNative = false,
} = {}) {
  const stagedCliDir = join(stageDir, stagedSubpath(currentPlatform));
  const entryPath = join(stagedCliDir, "bin", "originrouter.js");
  const version = intactVersion(stagedCliDir);
  if (!version || (expectedVersion && compareSemver(version, expectedVersion) < 0)) {
    throw Object.assign(new Error(`Could not verify staged OriginRouter CLI ${expectedVersion || ""} at ${entryPath}.`),
      { code: "UPDATE_POST_INSTALL_VERSION_MISMATCH" });
  }
  if (smokeTestFn) {
    const smoke = smokeTestFn({ entryPath, expectedVersion: version, execPath, timeoutMs });
    if (!smoke?.ok) {
      throw Object.assign(new Error(`Staged OriginRouter CLI smoke test failed: ${smoke?.reason || entryPath}.`),
        { code: "UPDATE_POST_INSTALL_VERSION_MISMATCH" });
    }
  }
  const integrity = integrityCheckFn?.(stagedCliDir, {
    currentPlatform, currentArch: archName, env, loadNative, allowFallbackClaude: false, isolated: true,
  });
  if (integrity?.ok === false) {
    throw Object.assign(new Error(`Staged OriginRouter CLI dependency verification failed: ${integrity.summary}.`), {
      code: "UPDATE_INTEGRITY_FAILED", integrity, missingPackages: integrity.missingPackages || [],
    });
  }
  return { version, stagedCliDir, entryPath, integrity };
}

function isWithin(root, path) {
  const local = relative(root, path);
  return local && local !== ".." && !local.startsWith(".." + sep) && !isAbsolute(local);
}

function shimSnapshot(path) {
  const stat = statEntry(path);
  if (!stat) return null;
  if (stat.isSymbolicLink()) return { link: readlinkSync(path) };
  if (stat.isFile()) return { content: readFileSync(path), mode: stat.mode & 0o7777 };
  throw new Error(`Cannot replace non-file npm bin entry: ${path}`);
}

function planShims(stageDir, packageRoot, liveCliDir, binDir, currentPlatform) {
  if (!binDir) return [];
  const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  const bins = typeof pkg.bin === "string" ? { [basename(pkg.name || "cli")]: pkg.bin } : pkg.bin || DEFAULT_BINS;
  const realRoot = realpathSync(packageRoot);
  const plan = [];
  for (const [name, target] of Object.entries(bins)) {
    if (!name || /[\\/:\u0000]/.test(name) || name === "." || name === ".." || typeof target !== "string") {
      throw new Error(`Invalid npm bin entry: ${name}`);
    }
    const stagedTarget = resolve(packageRoot, target);
    if (!isWithin(packageRoot, stagedTarget) || !isWithin(realRoot, realpathSync(stagedTarget))) {
      throw new Error(`Invalid npm bin target: ${target}`);
    }
    if (currentPlatform === "win32") {
      for (const suffix of ["", ".cmd", ".ps1"]) {
        const file = name + suffix;
        const source = join(stageDir, file);
        if (!statEntry(source)) continue;
        const path = join(binDir, file);
        const before = shimSnapshot(path);
        const content = readFileSync(source);
        if (!before?.content?.equals(content)) plan.push({ path, before, after: { content } });
      }
    } else {
      try { chmodSync(stagedTarget, 0o755); } catch {}
      const path = join(binDir, name);
      const before = shimSnapshot(path);
      const link = relative(binDir, resolve(liveCliDir, target));
      if (before?.link !== link) plan.push({ path, before, after: { link } });
    }
  }
  return plan;
}

function writeShim(path, value, options) {
  if (value === null) {
    rmSync(path, { force: true });
  } else if (value.link === undefined) {
    atomicWriteFileSync(path, value.content, { ...options, mode: value.mode });
  } else {
    const temporary = temporaryPath(dirname(path), ".or-l-");
    symlinkSync(value.link, temporary);
    try {
      renameSyncWithWindowsRetry(temporary, path, options);
    } finally {
      removeArtifact(temporary);
    }
  }
}

function applyShims(plan, changed, options) {
  for (const shim of plan) {
    writeShim(shim.path, shim.after, options);
    changed.push(shim);
  }
}

function rollbackShims(changed, options) {
  const errors = [];
  for (const shim of changed.reverse()) {
    try { writeShim(shim.path, shim.before, options); } catch (error) { errors.push(error); }
  }
  return errors;
}

export function swapStagedNpmInstall({
  stageDir, stagedCliDir, liveCliDir, scopeDir, binDir, currentPlatform = process.platform,
  signalTarget = process, rename, verifyInstalled, deferBackupCleanup = false,
}) {
  const options = { currentPlatform, rename };
  const dirOptions = { currentPlatform, rename, delaysMs: WINDOWS_DIR_RENAME_DELAYS_MS };
  let deferredSignal = null;
  const onInt = () => { deferredSignal ||= "SIGINT"; };
  const onTerm = () => { deferredSignal ||= "SIGTERM"; };
  signalTarget?.on?.("SIGINT", onInt);
  signalTarget?.on?.("SIGTERM", onTerm);
  let backupDir = null;
  let liveMoved = false;
  let installed = false;
  const changed = [];
  try {
    if (binDir) mkdirSync(binDir, { recursive: true });
    const plan = planShims(stageDir, stagedCliDir, liveCliDir, binDir, currentPlatform);
    if (statEntry(liveCliDir)) {
      backupDir = temporaryPath(scopeDir, NPM_BACKUP_PREFIX);
      renameSyncWithWindowsRetry(liveCliDir, backupDir, dirOptions);
      liveMoved = true;
    }
    renameSyncWithWindowsRetry(stagedCliDir, liveCliDir, dirOptions);
    installed = true;
    applyShims(plan, changed, options);
    verifyInstalled?.();
    if (!deferBackupCleanup) removeDirBestEffort(backupDir);
    return {
      swapped: true, deferred_signal: deferredSignal,
      ...(deferBackupCleanup && backupDir ? { backupDir } : {}),
    };
  } catch (error) {
    const rollbackErrors = rollbackShims(changed, options);
    try {
      if (installed) renameSyncWithWindowsRetry(liveCliDir, stagedCliDir, dirOptions);
      if (liveMoved) renameSyncWithWindowsRetry(backupDir, liveCliDir, dirOptions);
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    if (rollbackErrors.length) {
      error.rollback_errors = rollbackErrors;
      if (liveMoved && statEntry(backupDir)) {
        error.backup_dir = backupDir;
        error.message += ` Previous CLI preserved at ${backupDir}; rollback could not finish.`;
      }
    }
    throw error;
  } finally {
    signalTarget?.off?.("SIGINT", onInt);
    signalTarget?.off?.("SIGTERM", onTerm);
    removeDirBestEffort(stageDir);
  }
}

export function findOrphanedNpmUpdateArtifacts(context, currentPlatform = process.platform) {
  const paths = context?.method === "npm" && resolveNpmStagePaths(context, currentPlatform);
  if (!paths) return [];
  const { scopeDir, binDir } = paths;
  if (!statEntry(scopeDir)?.isDirectory()) return [];
  return [
    ...list(scopeDir).filter((name) => name.startsWith(NPM_STAGE_PREFIX) || isBackup(name))
      .map((name) => join(scopeDir, name)),
    ...list(binDir).filter((name) => RETIRED_BIN.test(name)).map((name) => join(binDir, name)),
  ];
}
