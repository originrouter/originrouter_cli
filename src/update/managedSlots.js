import { atomicWriteFileSync } from "../utils/atomicFile.js";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { verifyPackageIntegrity } from "../utils/installIntegrity.js";
import { compareSemver, parseSemver } from "./semver.js";

const PACKAGE_SCOPE = "@originrouter";
const PACKAGE_BASENAME = "cli";
const ACTIVE_VERSION_FILENAME = "active-version.json";
const STAGING_PREFIX = ".staging-";
const REPLACING_PREFIX = ".replacing-";

export function managedLayout(managedRoot) {
  const root = resolve(managedRoot);
  const binDir = join(root, "bin");
  const versionsDir = join(root, "versions");
  return {
    root,
    binDir,
    versionsDir,
    launcherPath: join(binDir, "launcher.cjs"),
    originrouterBinPath: join(binDir, "originrouter"),
    orBinPath: join(binDir, "or"),
    originrouterCmdPath: join(binDir, "originrouter.cmd"),
    orCmdPath: join(binDir, "or.cmd"),
    windowsServiceLauncherPath: join(binDir, "originrouter-windows-service.js"),
    activeFilePath: join(root, ACTIVE_VERSION_FILENAME),
    currentLinkPath: join(root, "current"),
    previousLinkPath: join(root, "previous"),
    slotDir(version) {
      return join(versionsDir, String(version));
    },
    slotPackageRoot(version) {
      return join(versionsDir, String(version), "node_modules", PACKAGE_SCOPE, PACKAGE_BASENAME);
    },
    slotEntryPath(version) {
      return join(versionsDir, String(version), "node_modules", PACKAGE_SCOPE, PACKAGE_BASENAME, "bin", "originrouter.js");
    },
    slotPackageJsonPath(version) {
      return join(versionsDir, String(version), "node_modules", PACKAGE_SCOPE, PACKAGE_BASENAME, "package.json");
    },
  };
}

function readJsonFile(path) {
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function atomicWriteFile(path, content, { mode = 0o644 } = {}) {
  atomicWriteFileSync(path, content, { mode, ensureDir: true });
}

function atomicSymlink(target, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true });
  const temp = `${linkPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try { unlinkSync(temp); } catch {}
  symlinkSync(target, temp);
  try {
    renameSync(temp, linkPath);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

export function readPackageVersionAt(packageRoot) {
  const pkg = readJsonFile(join(packageRoot, "package.json"));
  const version = typeof pkg?.version === "string" ? pkg.version.trim() : null;
  return version && parseSemver(version) ? version : null;
}

export function isValidSlotDir(slotDir) {
  const pkgRoot = join(slotDir, "node_modules", PACKAGE_SCOPE, PACKAGE_BASENAME);
  const entryPath = join(pkgRoot, "bin", "originrouter.js");
  return existsSync(entryPath) && Boolean(readPackageVersionAt(pkgRoot));
}

export function readActiveManagedState(managedRoot) {
  const layout = managedLayout(managedRoot);
  const data = readJsonFile(layout.activeFilePath);
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  return {
    version: typeof data.version === "string" && parseSemver(data.version) ? data.version.trim() : null,
    previous_version: typeof data.previous_version === "string" && parseSemver(data.previous_version)
      ? data.previous_version.trim()
      : null,
    updated_at: typeof data.updated_at === "string" ? data.updated_at : null,
    pending_verification: data.pending_verification ?? null,
    ...(data.rolled_back_from ? { rolled_back_from: data.rolled_back_from } : {}),
  };
}

export function writeActiveManagedState(managedRoot, state) {
  const layout = managedLayout(managedRoot);
  const payload = {
    version: state.version || null,
    previous_version: state.previous_version || null,
    updated_at: state.updated_at || new Date().toISOString(),
    pending_verification: state.pending_verification ?? null,
    ...(state.rolled_back_from ? { rolled_back_from: state.rolled_back_from } : {}),
  };
  atomicWriteFile(layout.activeFilePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o644 });
  return payload;
}

export function confirmActiveManagedVersionVerified(managedRoot, runningVersion) {
  const active = readActiveManagedState(managedRoot);
  if (active?.version !== runningVersion || active.pending_verification?.version !== runningVersion) return false;
  writeActiveManagedState(managedRoot, { ...active, pending_verification: null });
  return true;
}

export function listInstalledManagedVersions(managedRoot) {
  const layout = managedLayout(managedRoot);
  if (!existsSync(layout.versionsDir)) return [];
  const versions = [];
  for (const entry of readdirSync(layout.versionsDir)) {
    if (entry.startsWith(".")) continue;
    if (!parseSemver(entry)) continue;
    if (isValidSlotDir(layout.slotDir(entry))) versions.push(entry);
  }
  return versions.sort((a, b) => compareSemver(b, a));
}

export function resolveActiveSlotDir(managedRoot) {
  const layout = managedLayout(managedRoot);
  // 1. Cross-platform atomic `active-version.json` pointer is the canonical
  //    source of truth across POSIX and Windows.
  const active = readActiveManagedState(managedRoot);
  if (active?.version && isValidSlotDir(layout.slotDir(active.version))) {
    return layout.slotDir(active.version);
  }
  // 2. POSIX atomic `current` symlink fallback.
  try {
    if (lstatSync(layout.currentLinkPath).isSymbolicLink()) {
      const linkTarget = readlinkSync(layout.currentLinkPath);
      const resolved = isAbsolute(linkTarget)
        ? linkTarget
        : resolve(dirname(layout.currentLinkPath), linkTarget);
      if (isValidSlotDir(resolved)) return resolved;
    }
  } catch {}
  if (active?.previous_version && isValidSlotDir(layout.slotDir(active.previous_version))) {
    return layout.slotDir(active.previous_version);
  }
  // 3. Highest installed semver slot fallback.
  const installed = listInstalledManagedVersions(managedRoot);
  return installed.length > 0 ? layout.slotDir(installed[0]) : null;
}

export function resolveActiveSlotPackageRoot(managedRoot) {
  const slotDir = resolveActiveSlotDir(managedRoot);
  return slotDir ? join(slotDir, "node_modules", PACKAGE_SCOPE, PACKAGE_BASENAME) : null;
}

export function readActiveManagedVersion(managedRoot) {
  const pkgRoot = resolveActiveSlotPackageRoot(managedRoot);
  return pkgRoot ? readPackageVersionAt(pkgRoot) : null;
}

export function renderLauncherSource() {
  return String.raw`#!/usr/bin/env node
"use strict";

const {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync,
  renameSync, symlinkSync, unlinkSync, writeFileSync,
} = require("node:fs");
const { randomBytes } = require("node:crypto");
const { homedir } = require("node:os");
const { dirname, isAbsolute, join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");

const MANAGED_ROOT = resolve(__dirname, "..");
const VERSIONS_DIR = join(MANAGED_ROOT, "versions");

function entryForSlot(slotDir) {
  return join(slotDir, "node_modules", "@originrouter", "cli", "bin", "originrouter.js");
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(path, data, mode) {
  const temp = path + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode, flag: "wx" });
    const retryDelays = [10, 25, 50];
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(temp, path);
        break;
      } catch (error) {
        if (process.platform !== "win32" || !["EPERM", "EBUSY", "EACCES"].includes(error?.code)
          || attempt >= retryDelays.length) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelays[attempt]);
      }
    }
  } finally {
    try { unlinkSync(temp); } catch {}
  }
}

function restoreCurrentLink(version) {
  if (process.platform === "win32") return;
  const current = join(MANAGED_ROOT, "current");
  const temp = current + "." + process.pid + "." + randomBytes(4).toString("hex");
  try {
    symlinkSync(join("versions", version), temp);
    renameSync(temp, current);
  } finally {
    try { unlinkSync(temp); } catch {}
  }
}

function guardDaemonStart() {
  const command = process.argv[2];
  const isSupervisor = command === "daemon-supervisor";
  const isDaemon = command === "daemon" && (!process.argv[3] || process.argv[3].startsWith("-"));
  if (!isSupervisor && (!isDaemon || process.env.ORIGINROUTER_SUPERVISOR_GUARDED === "1")) return;
  if (isSupervisor) delete process.env.ORIGINROUTER_SUPERVISOR_GUARDED;
  try {
    const pointerPath = join(MANAGED_ROOT, "active-version.json");
    const active = readJson(pointerPath);
    const pending = active?.pending_verification;
    if (!pending || pending.version !== active.version) return;
    const attempts = Number(pending.attempts || 0);
    const maxAttempts = Number(pending.max_attempts || 2);
    const previous = pending.previous_version;
    const validVersion = /^v?[0-9]+[.][0-9]+[.][0-9]+(?:[-+][0-9A-Za-z.+-]+)?$/;
    if (attempts < maxAttempts || !validVersion.test(previous ?? "")
      || !existsSync(entryForSlot(join(VERSIONS_DIR, previous)))) {
      writeJson(pointerPath, { ...active, pending_verification: { ...pending, attempts: attempts + 1 } }, 0o644);
      if (isSupervisor) process.env.ORIGINROUTER_SUPERVISOR_GUARDED = "1";
      return;
    }

    const bad = active.version;
    writeJson(pointerPath, {
      version: previous, previous_version: null, updated_at: new Date().toISOString(),
      pending_verification: null, rolled_back_from: bad,
    }, 0o644);
    try { restoreCurrentLink(previous); } catch {}

    try {
      const homeArg = process.argv.indexOf("--originrouter-service-home");
      const stateDir = (homeArg >= 0 && process.argv[homeArg + 1])
        || process.env.ORIGINROUTER_HOME || join(homedir(), ".originrouter");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const statePath = join(stateDir, "update-state.json");
      const state = readJson(statePath) || {};
      const failed = Array.isArray(state.failed_versions) ? state.failed_versions : [];
      const message = "Version " + bad + " failed startup health verification and was rolled back to " + previous + ".";
      writeJson(statePath, {
        ...state,
        failed_versions: [...failed.filter((version) => version !== bad), bad].slice(-10),
        last_result: "auto_rolled_back",
        last_error: message,
        restart_required: false,
        ...(state.last_operation?.state === "running" ? {
          last_operation: { ...state.last_operation, state: "failed", completed_at: new Date().toISOString(), message },
        } : {}),
        installed_version: previous, previous_version: null, rolled_back_from: bad,
        staged_version: null, staged_at: null, staged_channel: null, target_version: null,
      }, 0o600);
    } catch {}
    console.error("[launcher] auto-rolled back " + bad + " -> " + previous);
  } catch {}
}

function resolveCandidateEntries() {
  const entries = [];
  const seen = new Set();
  const push = (slotDir) => {
    if (!slotDir) return;
    const entry = entryForSlot(slotDir);
    if (seen.has(entry) || !existsSync(entry)) return;
    seen.add(entry);
    entries.push(entry);
  };

  const active = readJson(join(MANAGED_ROOT, "active-version.json"));
  if (active && typeof active.version === "string") {
    push(join(VERSIONS_DIR, active.version));
  }

  const currentLink = join(MANAGED_ROOT, "current");
  try {
    if (lstatSync(currentLink).isSymbolicLink()) {
      const target = readlinkSync(currentLink);
      push(isAbsolute(target) ? target : resolve(dirname(currentLink), target));
    }
  } catch {}

  if (active && typeof active.previous_version === "string") {
    push(join(VERSIONS_DIR, active.previous_version));
  }

  try {
    const names = readdirSync(VERSIONS_DIR)
      .filter((name) => !name.startsWith("."))
      .sort()
      .reverse();
    for (const name of names) push(join(VERSIONS_DIR, name));
  } catch {}

  return entries;
}

(async () => {
  guardDaemonStart();
  const candidates = resolveCandidateEntries();
  if (candidates.length === 0) {
    console.error("OriginRouter installation is incomplete: no installed version found in " + VERSIONS_DIR);
    console.error("Re-run the OriginRouter installer to restore the CLI.");
    process.exitCode = 1;
    return;
  }
  await import(pathToFileURL(candidates[0]).href);
})().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : 1;
});
`;
}

function renderWindowsCmdShim() {
  return [
    "@echo off",
    "setlocal",
    'node "%~dp0launcher.cjs" %*',
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

export function ensureManagedBinShims(managedRoot, {
  activeSlotPackageRoot = null,
  platformName = process.platform,
} = {}) {
  const layout = managedLayout(managedRoot);
  mkdirSync(layout.binDir, { recursive: true });
  atomicWriteFile(layout.launcherPath, renderLauncherSource(), { mode: 0o755 });

  if (platformName === "win32") {
    const cmdContent = renderWindowsCmdShim();
    atomicWriteFile(layout.originrouterCmdPath, cmdContent, { mode: 0o755 });
    atomicWriteFile(layout.orCmdPath, cmdContent, { mode: 0o755 });
    const pkgRoot = activeSlotPackageRoot || resolveActiveSlotPackageRoot(managedRoot);
    const sourceWinService = pkgRoot ? join(pkgRoot, "bin", "originrouter-windows-service.js") : null;
    if (sourceWinService && existsSync(sourceWinService)) {
      atomicWriteFileSync(layout.windowsServiceLauncherPath, readFileSync(sourceWinService));
    }
  } else {
    atomicSymlink("launcher.cjs", layout.originrouterBinPath);
    atomicSymlink("launcher.cjs", layout.orBinPath);
  }
  return layout;
}

export function createStagingDir(managedRoot, targetVersion) {
  const layout = managedLayout(managedRoot);
  mkdirSync(layout.versionsDir, { recursive: true });
  const safeVersion = String(targetVersion || "latest").replace(/[^0-9A-Za-z._-]/g, "_");
  const dir = join(layout.versionsDir, `${STAGING_PREFIX}${safeVersion}-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function removeDirBestEffort(path) {
  if (!path || !existsSync(path)) return false;
  try {
    rmSync(path, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function cleanupStaleStagingDirs(managedRoot) {
  const layout = managedLayout(managedRoot);
  if (!existsSync(layout.versionsDir)) return [];
  const removed = [];
  for (const entry of readdirSync(layout.versionsDir)) {
    if (!entry.startsWith(STAGING_PREFIX) && !entry.startsWith(REPLACING_PREFIX)) continue;
    const full = join(layout.versionsDir, entry);
    if (removeDirBestEffort(full)) removed.push(entry);
  }
  return removed;
}

export function defaultSmokeTestSlot({
  entryPath,
  expectedVersion,
  execPath = process.execPath,
  timeoutMs = 15_000,
}) {
  const result = spawnSync(execPath, [entryPath, "--version"], {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    env: { ...process.env, ORIGINROUTER_DISABLE_UPDATE_CHECK: "1" },
  });
  if (result.error) {
    return { ok: false, reason: result.error.message };
  }
  if (result.status !== 0) {
    return {
      ok: false,
      reason: `staged binary exited with code ${result.status}${result.stderr ? `: ${result.stderr.trim()}` : ""}`,
    };
  }
  const reported = String(result.stdout || "").trim().split(/\r?\n/).pop()?.trim() || "";
  if (expectedVersion && parseSemver(reported) && compareSemver(reported, expectedVersion) < 0) {
    return {
      ok: false,
      reason: `staged binary reported version ${reported}, expected >= ${expectedVersion}`,
    };
  }
  if (!parseSemver(reported)) {
    return { ok: false, reason: `staged binary reported invalid version output: ${JSON.stringify(reported)}` };
  }
  return { ok: true, version: reported };
}

export function verifyStagedSlot(stagingDir, {
  expectedVersion = null,
  execPath = process.execPath,
  timeoutMs = 15_000,
  smokeTestFn = defaultSmokeTestSlot,
  platformName = process.platform,
  archName = process.arch,
  env = process.env,
  loadNative = platformName === process.platform && archName === process.arch,
  allowFallbackClaude = false,
  integrityCheckFn = verifyPackageIntegrity,
} = {}) {
  const pkgRoot = join(stagingDir, "node_modules", PACKAGE_SCOPE, PACKAGE_BASENAME);
  const entryPath = join(pkgRoot, "bin", "originrouter.js");
  if (!existsSync(entryPath)) {
    const error = new Error(`Staged OriginRouter CLI is missing entrypoint at ${entryPath}.`);
    error.code = "UPDATE_POST_INSTALL_VERSION_MISMATCH";
    throw error;
  }
  const installedVersion = readPackageVersionAt(pkgRoot);
  if (!installedVersion || (expectedVersion && compareSemver(installedVersion, expectedVersion) < 0)) {
    const error = new Error(
      `Staged OriginRouter CLI version (${installedVersion || "unknown"}) did not match expected ${expectedVersion || "semver"}.`,
    );
    error.code = "UPDATE_POST_INSTALL_VERSION_MISMATCH";
    throw error;
  }
  const smoke = smokeTestFn({
    entryPath,
    expectedVersion: installedVersion,
    execPath,
    timeoutMs,
  });
  if (!smoke?.ok) {
    const error = new Error(
      `Staged OriginRouter CLI ${installedVersion} failed pre-commit verification: ${smoke?.reason || "unknown error"}.`,
    );
    error.code = "UPDATE_POST_INSTALL_VERSION_MISMATCH";
    throw error;
  }
  const integrity = integrityCheckFn(pkgRoot, {
    currentPlatform: platformName,
    currentArch: archName,
    env,
    loadNative,
    allowFallbackClaude,
  });
  if (integrity && integrity.ok === false) {
    const error = new Error(
      `Staged OriginRouter CLI ${installedVersion} failed dependency integrity verification: ${integrity.summary || "incomplete runtime dependencies"}.`,
    );
    error.code = "UPDATE_INTEGRITY_FAILED";
    error.integrity = integrity;
    error.missingPackages = integrity.missingPackages || [];
    throw error;
  }
  return { version: installedVersion, packageRoot: pkgRoot, entryPath, integrity };
}

export function switchManagedSlot(managedRoot, targetVersion, {
  platformName = process.platform,
  pendingVerification = false,
  maxAttempts = 2,
} = {}) {
  const layout = managedLayout(managedRoot);
  const targetSlotDir = layout.slotDir(targetVersion);
  if (!isValidSlotDir(targetSlotDir)) {
    const error = new Error(`Target OriginRouter version ${targetVersion} is not installed in ${layout.versionsDir}.`);
    error.code = "UPDATE_ROLLBACK_UNAVAILABLE";
    throw error;
  }
  const currentActive = readActiveManagedVersion(managedRoot);
  const existingState = readActiveManagedState(managedRoot);
  const previousVersion = currentActive && currentActive !== targetVersion
    ? currentActive
    : (existingState?.previous_version && existingState.previous_version !== targetVersion
      ? existingState.previous_version
      : null);

  ensureManagedBinShims(managedRoot, {
    activeSlotPackageRoot: layout.slotPackageRoot(targetVersion),
    platformName,
  });

  if (platformName !== "win32") {
    atomicSymlink(join("versions", targetVersion), layout.currentLinkPath);
    if (previousVersion && isValidSlotDir(layout.slotDir(previousVersion))) {
      atomicSymlink(join("versions", previousVersion), layout.previousLinkPath);
    }
  }

  const nextState = writeActiveManagedState(managedRoot, {
    version: targetVersion,
    previous_version: previousVersion,
    pending_verification: pendingVerification && previousVersion && isValidSlotDir(layout.slotDir(previousVersion))
      ? {
          version: targetVersion, previous_version: previousVersion,
          attempts: 0, max_attempts: maxAttempts, activated_at: new Date().toISOString(),
        }
      : null,
  });

  return {
    version: targetVersion,
    previous_version: previousVersion,
    state: nextState,
    slot_dir: targetSlotDir,
    package_root: layout.slotPackageRoot(targetVersion),
    launcher_path: platformName === "win32" ? layout.launcherPath : layout.originrouterBinPath,
  };
}

export function pruneManagedSlots(managedRoot, {
  keepVersions = [],
} = {}) {
  const layout = managedLayout(managedRoot);
  if (!existsSync(layout.versionsDir)) return [];
  const active = readActiveManagedState(managedRoot);
  const keep = new Set([
    ...keepVersions.filter(Boolean),
    active?.version,
    active?.previous_version,
  ].filter(Boolean));
  const removed = [];
  for (const entry of readdirSync(layout.versionsDir)) {
    if (keep.has(entry)) continue;
    const isTemp = entry.startsWith(STAGING_PREFIX) || entry.startsWith(REPLACING_PREFIX);
    if (!isTemp && !parseSemver(entry)) continue;
    if (removeDirBestEffort(join(layout.versionsDir, entry))) {
      removed.push(entry);
    }
  }
  return removed;
}

export function commitStagedSlot(managedRoot, stagingDir, {
  expectedVersion = null,
  platformName = process.platform,
  archName = process.arch,
  currentRunningVersion = null,
  activate = true,
  execPath = process.execPath,
  timeoutMs = 15_000,
  smokeTestFn = defaultSmokeTestSlot,
  env = process.env,
  loadNative = platformName === process.platform && archName === process.arch,
  allowFallbackClaude = false,
  integrityCheckFn = verifyPackageIntegrity,
} = {}) {
  const layout = managedLayout(managedRoot);
  mkdirSync(layout.versionsDir, { recursive: true });
  const verified = verifyStagedSlot(stagingDir, {
    expectedVersion,
    execPath,
    timeoutMs,
    smokeTestFn,
    platformName,
    archName,
    env,
    loadNative,
    allowFallbackClaude,
    integrityCheckFn,
  });
  if (!activate && expectedVersion && compareSemver(verified.version, expectedVersion) !== 0) {
    const error = new Error(`Staged OriginRouter CLI ${verified.version} did not match ${expectedVersion}.`);
    error.code = "UPDATE_POST_INSTALL_VERSION_MISMATCH";
    throw error;
  }
  const targetSlotDir = layout.slotDir(verified.version);
  let replacedBackup = null;
  if (existsSync(targetSlotDir)) {
    replacedBackup = join(
      layout.versionsDir,
      `${REPLACING_PREFIX}${verified.version}-${process.pid}-${randomBytes(4).toString("hex")}`,
    );
    renameSync(targetSlotDir, replacedBackup);
  }
  try {
    renameSync(stagingDir, targetSlotDir);
  } catch (error) {
    if (replacedBackup && existsSync(replacedBackup) && !existsSync(targetSlotDir)) {
      try { renameSync(replacedBackup, targetSlotDir); } catch {}
    }
    throw error;
  }

  if (!activate) {
    if (replacedBackup) removeDirBestEffort(replacedBackup);
    return { version: verified.version, slot_dir: targetSlotDir, package_root: layout.slotPackageRoot(verified.version) };
  }

  let switched;
  try {
    switched = switchManagedSlot(managedRoot, verified.version, { platformName });
  } catch (error) {
    // If switching fails and we replaced an existing identical slot, restore it.
    if (replacedBackup && existsSync(replacedBackup)) {
      removeDirBestEffort(targetSlotDir);
      try { renameSync(replacedBackup, targetSlotDir); } catch {}
    }
    throw error;
  }

  if (replacedBackup) removeDirBestEffort(replacedBackup);
  const pruned = pruneManagedSlots(managedRoot, {
    keepVersions: [verified.version, switched.previous_version, currentRunningVersion],
  });
  return {
    ...switched,
    pruned,
  };
}
