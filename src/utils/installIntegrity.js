import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { CMD_SHIM_PATTERN, resolveWindowsCommand } from "./spawn.js";

const DEFAULT_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLAUDE_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

// Matches @anthropic-ai/claude-agent-sdk's own `mx()` check: `.js`/`.mjs` run
// under node, while native binaries (`.exe` on Windows, extensionless on POSIX)
// execute directly. `.cmd`, `.bat`, and `.cjs` must NEVER be handed to
// `pathToClaudeCodeExecutable` because the SDK spawns them directly without
// shell/node and fails with EINVAL.
const SDK_SUPPORTED_JS_EXTENSIONS = [".js", ".mjs"];

function readJsonSafe(path) {
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function isFile(path) {
  if (!path) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function detectLinuxMusl(currentPlatform = process.platform) {
  if (currentPlatform !== "linux") return false;
  try {
    const report = typeof process.report?.getReport === "function"
      ? process.report.getReport()
      : null;
    return report != null && report.header?.glibcVersionRuntime === undefined;
  } catch {
    return false;
  }
}

export function claudeSdkPlatformPackageCandidates({
  currentPlatform = process.platform,
  currentArch = process.arch,
  isMusl = detectLinuxMusl(currentPlatform),
} = {}) {
  const binaryName = currentPlatform === "win32" ? "claude.exe" : "claude";
  let packageNames;
  if (currentPlatform === "android") {
    packageNames = [`${CLAUDE_SDK_PACKAGE}-linux-${currentArch}-android`];
  } else if (currentPlatform === "linux") {
    packageNames = isMusl
      ? [`${CLAUDE_SDK_PACKAGE}-linux-${currentArch}-musl`, `${CLAUDE_SDK_PACKAGE}-linux-${currentArch}`]
      : [`${CLAUDE_SDK_PACKAGE}-linux-${currentArch}`, `${CLAUDE_SDK_PACKAGE}-linux-${currentArch}-musl`];
  } else {
    packageNames = [`${CLAUDE_SDK_PACKAGE}-${currentPlatform}-${currentArch}`];
  }
  return packageNames.map((packageName) => ({
    packageName,
    binaryName,
    subpath: `${packageName}/${binaryName}`,
  }));
}

function findPackageDirUp(startDir, packageName) {
  const parts = packageName.split("/");
  let current = resolve(startDir);
  while (true) {
    const candidate = join(current, "node_modules", ...parts);
    if (isFile(join(candidate, "package.json"))) return candidate;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function resolvePackageDir(packageRoot, packageName) {
  const root = resolve(packageRoot);
  try {
    const req = createRequire(join(root, "package.json"));
    const entry = req.resolve(packageName);
    let current = dirname(entry);
    while (true) {
      const pkg = readJsonSafe(join(current, "package.json"));
      if (pkg?.name === packageName) return current;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {
    // Fall through to filesystem walk (e.g. packages whose exports map blocks CJS resolve).
  }
  return findPackageDirUp(root, packageName);
}

export function inspectClaudeSdkBinary({
  packageRoot = DEFAULT_PACKAGE_ROOT,
  currentPlatform = process.platform,
  currentArch = process.arch,
  isMusl = detectLinuxMusl(currentPlatform),
} = {}) {
  const candidates = claudeSdkPlatformPackageCandidates({ currentPlatform, currentArch, isMusl });
  const primary = candidates[0] || {
    packageName: `${CLAUDE_SDK_PACKAGE}-${currentPlatform}-${currentArch}`,
    binaryName: currentPlatform === "win32" ? "claude.exe" : "claude",
  };

  const sdkDir = resolvePackageDir(packageRoot, CLAUDE_SDK_PACKAGE);
  const sdkPkgPath = sdkDir ? join(sdkDir, "package.json") : null;
  if (!sdkDir || !isFile(sdkPkgPath)) {
    return {
      sdkInstalled: false,
      sdkVersion: null,
      claudeCodeVersion: null,
      sdkInstallPrefix: null,
      expectedPackage: primary.packageName,
      expectedPackageSpec: primary.packageName,
      bundledBinaryPath: null,
    };
  }

  const sdkPkg = readJsonSafe(sdkPkgPath);
  const sdkVersion = typeof sdkPkg?.version === "string" ? sdkPkg.version.trim() : null;
  const claudeCodeVersion = typeof sdkPkg?.claudeCodeVersion === "string"
    ? sdkPkg.claudeCodeVersion.trim()
    : null;
  const expectedSpecVersion = sdkPkg?.optionalDependencies?.[primary.packageName] || sdkVersion;
  const expectedPackageSpec = expectedSpecVersion
    ? `${primary.packageName}@${expectedSpecVersion}`
    : primary.packageName;

  const sdkRequire = createRequire(sdkPkgPath);
  // Directory owning the `node_modules` that holds @anthropic-ai/claude-agent-sdk
  // (e.g. `<stagingDir>` or `<cli>/` or `<npmPrefix>`). Installing the missing
  // platform package with `--prefix <sdkInstallPrefix>` guarantees Node resolves
  // it from `sdkPkgPath` whether dependencies are nested or hoisted.
  const sdkInstallPrefix = resolve(sdkDir, "..", "..", "..");
  const isExactVersion = (value) => typeof value === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value);
  let bundledBinaryPath = null;
  let bundledBinaryVersion = null;
  let versionMismatch = false;
  for (const candidate of candidates) {
    const candidateSpecVersion = sdkPkg?.optionalDependencies?.[candidate.packageName] || sdkVersion;
    let candidateBinary = null;
    try {
      const resolved = sdkRequire.resolve(candidate.subpath);
      if (isFile(resolved)) candidateBinary = resolved;
    } catch {
      // Fall back to direct node_modules walk in case exports omits the binary subpath.
    }
    if (!candidateBinary) {
      const platformDir = findPackageDirUp(sdkDir, candidate.packageName);
      const directBinary = platformDir ? join(platformDir, candidate.binaryName) : null;
      if (isFile(directBinary)) candidateBinary = directBinary;
    }
    if (!candidateBinary) continue;

    const platformPkg = readJsonSafe(join(dirname(candidateBinary), "package.json"));
    const installedPlatformVersion = typeof platformPkg?.version === "string"
      ? platformPkg.version.trim()
      : null;
    if (
      isExactVersion(candidateSpecVersion)
      && installedPlatformVersion
      && installedPlatformVersion !== candidateSpecVersion
    ) {
      bundledBinaryVersion = installedPlatformVersion;
      versionMismatch = true;
      continue;
    }
    bundledBinaryPath = candidateBinary;
    bundledBinaryVersion = installedPlatformVersion;
    versionMismatch = false;
    break;
  }

  return {
    sdkInstalled: true,
    sdkVersion,
    claudeCodeVersion,
    sdkInstallPrefix,
    expectedPackage: primary.packageName,
    expectedPackageSpec,
    bundledBinaryPath,
    bundledBinaryVersion,
    versionMismatch,
  };
}

function isUsableSdkExecutablePath(candidatePath, currentPlatform) {
  if (!isFile(candidatePath)) return false;
  const lower = candidatePath.toLowerCase();
  if (CMD_SHIM_PATTERN.test(lower) || lower.endsWith(".cjs")) return false;
  if (currentPlatform === "win32") {
    return lower.endsWith(".exe") || SDK_SUPPORTED_JS_EXTENSIONS.some((ext) => lower.endsWith(ext));
  }
  if (SDK_SUPPORTED_JS_EXTENSIONS.some((ext) => lower.endsWith(ext))) return true;
  try {
    accessSync(candidatePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function unwrapClaudeCodeNpmDir(npmPrefixDir, { currentPlatform, currentArch }) {
  if (!npmPrefixDir) return [];
  const claudeCodeDir = join(npmPrefixDir, "node_modules", "@anthropic-ai", "claude-code");
  if (currentPlatform === "win32") {
    return [
      join(claudeCodeDir, "node_modules", `@anthropic-ai`, `claude-code-win32-${currentArch}`, "claude.exe"),
      join(claudeCodeDir, "bin", "claude.exe"),
      join(claudeCodeDir, "cli.js"),
    ];
  }
  return [
    join(claudeCodeDir, "node_modules", "@anthropic-ai", `claude-code-${currentPlatform}-${currentArch}`, "claude"),
    join(claudeCodeDir, "bin", "claude"),
    join(claudeCodeDir, "cli.js"),
  ];
}

export function findFallbackClaudeExecutable({
  env = process.env,
  currentPlatform = process.platform,
  currentArch = process.arch,
  homeDir = null,
} = {}) {
  const candidates = [];
  const explicit = String(env?.ORIGINROUTER_CLAUDE_EXECUTABLE || "").trim();
  if (explicit) candidates.push(explicit);

  const home = homeDir || env?.USERPROFILE || env?.HOME || homedir();
  if (currentPlatform === "win32") {
    const resolved = resolveWindowsCommand("claude", env);
    if (resolved && resolved !== "claude") {
      if (CMD_SHIM_PATTERN.test(resolved)) {
        candidates.push(...unwrapClaudeCodeNpmDir(dirname(resolved), { currentPlatform, currentArch }));
      } else {
        candidates.push(resolved);
      }
    }
    if (env?.APPDATA) {
      candidates.push(...unwrapClaudeCodeNpmDir(join(env.APPDATA, "npm"), { currentPlatform, currentArch }));
    }
    if (home) {
      candidates.push(join(home, ".local", "bin", "claude.exe"));
    }
  } else {
    const pathEntries = String(env?.PATH || "")
      .split(":")
      .map((entry) => entry.trim())
      .filter(Boolean);
    for (const dir of pathEntries) {
      candidates.push(join(dir, "claude"));
    }
    if (home) {
      candidates.push(join(home, ".local", "bin", "claude"));
    }
  }

  for (const candidate of candidates) {
    if (isUsableSdkExecutablePath(candidate, currentPlatform)) {
      return candidate;
    }
  }
  return null;
}

export function resolveClaudeSdkExecutable({
  packageRoot = DEFAULT_PACKAGE_ROOT,
  env = process.env,
  currentPlatform = process.platform,
  currentArch = process.arch,
  isMusl = detectLinuxMusl(currentPlatform),
  homeDir = null,
} = {}) {
  const inspection = inspectClaudeSdkBinary({ packageRoot, currentPlatform, currentArch, isMusl });
  if (!inspection.sdkInstalled) {
    return { ok: false, source: "sdk_missing", path: null, ...inspection };
  }
  if (inspection.bundledBinaryPath) {
    return { ok: true, source: "bundled", path: inspection.bundledBinaryPath, ...inspection };
  }
  const fallback = findFallbackClaudeExecutable({ env, currentPlatform, currentArch, homeDir });
  if (fallback) {
    return { ok: true, source: "fallback", path: fallback, ...inspection };
  }
  return { ok: false, source: "binary_missing", path: null, ...inspection };
}

export function verifyPackageIntegrity(packageRoot = DEFAULT_PACKAGE_ROOT, {
  currentPlatform = process.platform,
  currentArch = process.arch,
  isMusl = detectLinuxMusl(currentPlatform),
  env = process.env,
  loadNative = currentPlatform === process.platform && currentArch === process.arch,
  allowFallbackClaude = false,
  isolated = false,
  homeDir = null,
} = {}) {
  const root = resolve(packageRoot);
  const pkgJsonPath = join(root, "package.json");
  const pkg = readJsonSafe(pkgJsonPath);
  const deps = pkg?.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {};
  const checks = [];
  const missingPackages = [];
  let healPrefixDir = null;

  if (Object.keys(deps).length === 0) {
    return { ok: true, checks, missingPackages, summary: "no runtime dependencies declared" };
  }

  const req = createRequire(pkgJsonPath);
  const canonicalRoot = isolated ? realpathSync(root) : root;
  const isLocal = (path) => {
    if (!isolated) return true;
    if (!path) return false;
    const rel = relative(canonicalRoot, realpathSync(path));
    return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  };

  if (deps["better-sqlite3"]) {
    try {
      const resolved = req.resolve("better-sqlite3");
      if (!isLocal(resolved)) throw new Error("better-sqlite3 resolves outside the staged package");
      if (loadNative) {
        const BetterSqlite3 = req("better-sqlite3");
        if (typeof BetterSqlite3 !== "function") {
          throw new Error("better-sqlite3 did not export a constructor");
        }
      }
      checks.push({ name: "better-sqlite3", ok: true, detail: resolved });
    } catch (error) {
      checks.push({
        name: "better-sqlite3",
        ok: false,
        detail: error?.message || "failed to load better-sqlite3 native module",
      });
    }
  }

  if (deps["node-pty"]) {
    try {
      const resolved = req.resolve("node-pty");
      if (!isLocal(resolved)) throw new Error("node-pty resolves outside the staged package");
      const ptyPkgDir = resolvePackageDir(root, "node-pty");
      if (currentPlatform !== "win32" && ptyPkgDir && isLocal(ptyPkgDir)) {
        const spawnHelper = join(ptyPkgDir, "prebuilds", `${currentPlatform}-${currentArch}`, "spawn-helper");
        if (existsSync(spawnHelper)) {
          try {
            accessSync(spawnHelper, fsConstants.X_OK);
          } catch {
            try { chmodSync(spawnHelper, 0o755); } catch {}
          }
        }
      }
      if (loadNative) {
        const pty = req("node-pty");
        if (typeof pty?.spawn !== "function") {
          throw new Error("node-pty did not export spawn()");
        }
      }
      checks.push({ name: "node-pty", ok: true, detail: resolved });
    } catch (error) {
      checks.push({
        name: "node-pty",
        ok: false,
        detail: error?.message || "failed to load node-pty native module",
      });
    }
  }

  if (deps[CLAUDE_SDK_PACKAGE]) {
    const sdk = resolveClaudeSdkExecutable({
      packageRoot: root,
      env,
      currentPlatform,
      currentArch,
      isMusl,
      homeDir,
    });
    if (!sdk.sdkInstalled || !isLocal(sdk.sdkInstallPrefix)) {
      checks.push({
        name: "claude-agent-sdk",
        ok: false,
        detail: `${CLAUDE_SDK_PACKAGE} is not installed`,
      });
    } else if (sdk.source === "bundled" && isLocal(sdk.bundledBinaryPath)) {
      checks.push({
        name: "claude-agent-sdk",
        ok: true,
        detail: `${sdk.sdkVersion || "installed"} (${sdk.expectedPackage})`,
      });
    } else if (allowFallbackClaude && sdk.source === "fallback") {
      checks.push({
        name: "claude-agent-sdk",
        ok: true,
        degraded: true,
        missingPackageSpec: sdk.expectedPackageSpec,
        detail: `bundled ${sdk.expectedPackage} missing; using fallback ${sdk.path}`,
      });
      if (sdk.expectedPackageSpec) missingPackages.push(sdk.expectedPackageSpec);
      if (sdk.sdkInstallPrefix) healPrefixDir = sdk.sdkInstallPrefix;
    } else {
      checks.push({
        name: "claude-agent-sdk",
        ok: false,
        missingPackageSpec: sdk.expectedPackageSpec,
        detail: sdk.versionMismatch
          ? `platform binary package ${sdk.expectedPackage}@${sdk.bundledBinaryVersion} does not match required ${sdk.expectedPackageSpec}`
          : `missing native binary package ${sdk.expectedPackageSpec} (npm may have skipped optionalDependencies)`,
      });
      if (sdk.expectedPackageSpec) missingPackages.push(sdk.expectedPackageSpec);
      if (sdk.sdkInstallPrefix) healPrefixDir = sdk.sdkInstallPrefix;
    }
  }

  const failed = checks.filter((item) => !item.ok);
  return {
    ok: failed.length === 0,
    checks,
    missingPackages: [...new Set(missingPackages)],
    healPrefixDir,
    summary: failed.length === 0
      ? "all runtime dependencies verified"
      : failed.map((item) => `${item.name}: ${item.detail}`).join("; "),
  };
}

export function detectDuplicateOriginRouterInstalls({
  env = process.env,
  currentPlatform = process.platform,
} = {}) {
  const separator = currentPlatform === "win32" ? ";" : ":";
  const rawPath = currentPlatform === "win32"
    ? (env?.PATH || env?.Path || "")
    : (env?.PATH || "");
  const dirs = String(rawPath)
    .split(separator)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  const candidates = currentPlatform === "win32"
    ? ["originrouter.cmd", "originrouter.exe"]
    : ["originrouter"];
  const found = [];
  const seenCanonical = new Set();

  for (const dir of dirs) {
    for (const file of candidates) {
      const full = join(dir, file);
      if (!isFile(full)) continue;
      let canonical = full;
      try { canonical = realpathSync(full); } catch {}
      const key = currentPlatform === "win32" ? canonical.toLowerCase() : canonical;
      if (seenCanonical.has(key)) continue;
      seenCanonical.add(key);
      found.push({ path: full, canonical });
    }
  }

  return {
    duplicate: found.length > 1,
    active: found[0]?.path || null,
    installations: found.map((item) => item.path),
  };
}

export function detectWindowsGitBash({
  env = process.env,
  currentPlatform = process.platform,
} = {}) {
  if (currentPlatform !== "win32") {
    return { applicable: false, available: true, path: null };
  }
  const candidates = [];
  const explicit = String(env?.CLAUDE_CODE_GIT_BASH_PATH || "").trim().replace(/^"(.*)"$/, "$1");
  if (explicit) candidates.push(explicit);

  const onPath = resolveWindowsCommand("bash", env);
  if (onPath && onPath !== "bash" && onPath.toLowerCase().endsWith(".exe")) {
    candidates.push(onPath);
  }
  const programFiles = env?.ProgramFiles || env?.PROGRAMFILES || "C:\\Program Files";
  const programFilesX86 = env?.["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  candidates.push(
    join(programFiles, "Git", "bin", "bash.exe"),
    join(programFiles, "Git", "usr", "bin", "bash.exe"),
    join(programFilesX86, "Git", "bin", "bash.exe"),
    "D:\\Git\\bin\\bash.exe",
  );
  if (env?.LOCALAPPDATA) {
    candidates.push(join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"));
  }
  for (const candidate of candidates) {
    if (isFile(candidate)) {
      return { applicable: true, available: true, path: candidate };
    }
  }
  return { applicable: true, available: false, path: null };
}
