import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readActiveManagedVersion } from "./managedSlots.js";
import { parseSemver } from "./semver.js";

const PACKAGE_NAME = "@originrouter/cli";
const MODULE_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function ancestorDirectories(path) {
  const values = [];
  let current = resolve(path);
  const root = parse(current).root;
  while (true) {
    values.push(current);
    if (current === root) return values;
    current = dirname(current);
  }
}

function isPnpmLayout(path) {
  return path.includes(`${join("node_modules", ".pnpm")}`)
    || ancestorDirectories(path).some((dir) => existsSync(join(dir, "node_modules", ".modules.yaml")));
}

function isBunLayout(path) {
  return path.includes(".bun/install/global") || path.includes(".bun\\install\\global");
}

function linkedPackageRoot(packageRoot) {
  try {
    const lexicalRoot = resolve(packageRoot);
    const parent = dirname(lexicalRoot);
    const entry = join(parent, "cli");
    return existsSync(entry) && lstatSync(entry).isSymbolicLink();
  } catch {
    return false;
  }
}

function detectManagedSlotLayout(lexicalRoot) {
  const scopeDir = dirname(lexicalRoot);
  const nodeModulesDir = dirname(scopeDir);
  if (basename(lexicalRoot) !== "cli"
    || basename(scopeDir) !== "@originrouter"
    || basename(nodeModulesDir) !== "node_modules") {
    return null;
  }
  const slotDir = dirname(nodeModulesDir);
  const slotVersion = basename(slotDir);
  if (!parseSemver(slotVersion)) return null;
  const versionsDir = dirname(slotDir);
  if (basename(versionsDir) !== "versions") return null;
  const managedRoot = dirname(versionsDir);
  const hasMarker = existsSync(join(managedRoot, "active-version.json"))
    || existsSync(join(managedRoot, "current"))
    || existsSync(join(managedRoot, "bin", "launcher.cjs"));
  if (!hasMarker) return null;
  return {
    managedRoot,
    versionsDir,
    binDir: join(managedRoot, "bin"),
    slotVersion,
  };
}

function detectNpmGlobalLayout(lexicalRoot, platformName = process.platform) {
  const scopeDir = dirname(lexicalRoot);
  const nodeModulesDir = dirname(scopeDir);
  if (basename(lexicalRoot) !== "cli"
    || basename(scopeDir) !== "@originrouter"
    || basename(nodeModulesDir) !== "node_modules") {
    return { npmPrefix: null, binDir: null };
  }
  const parentOfNodeModules = dirname(nodeModulesDir);
  if (platformName === "win32") {
    return { npmPrefix: parentOfNodeModules, binDir: parentOfNodeModules };
  }
  if (basename(parentOfNodeModules) === "lib") {
    const npmPrefix = dirname(parentOfNodeModules);
    return { npmPrefix, binDir: join(npmPrefix, "bin") };
  }
  return { npmPrefix: null, binDir: null };
}

export function detectInstallContext({
  packageRoot = MODULE_PACKAGE_ROOT,
  entryPath = process.argv[1],
  env = process.env,
  platformName = process.platform,
} = {}) {
  const lexicalRoot = resolve(packageRoot);
  let canonicalRoot = lexicalRoot;
  try { canonicalRoot = realpathSync(lexicalRoot); } catch {}
  const paths = [lexicalRoot, canonicalRoot, resolve(entryPath || lexicalRoot)];
  const inNodeModules = paths.some((path) => path.includes(`${join("node_modules", "@originrouter", "cli")}`));
  const linked = linkedPackageRoot(lexicalRoot)
    || (!inNodeModules && existsSync(join(canonicalRoot, ".git")));
  const managed = !linked
    ? (detectManagedSlotLayout(lexicalRoot) || detectManagedSlotLayout(canonicalRoot))
    : null;

  let method = "source";
  if (managed) method = "managed";
  else if (!linked && paths.some(isPnpmLayout)) method = "pnpm";
  else if (!linked && (paths.some(isBunLayout) || /\bbun\//.test(env.npm_config_user_agent || ""))) method = "bun";
  else if (!linked && inNodeModules) method = "npm";

  const commands = {
    managed: {
      command: "npm",
      args: ["install", "--no-audit", "--no-fund", "--no-save", `${PACKAGE_NAME}@latest`],
      display: "originrouter update",
    },
    npm: { command: "npm", args: ["install", "--global", `${PACKAGE_NAME}@latest`] },
    pnpm: { command: "pnpm", args: ["add", "--global", `${PACKAGE_NAME}@latest`] },
    bun: { command: "bun", args: ["install", "--global", `${PACKAGE_NAME}@latest`] },
  };
  const action = commands[method] || null;
  const { npmPrefix, binDir } = method === "npm"
    ? detectNpmGlobalLayout(lexicalRoot, platformName)
    : { npmPrefix: null, binDir: managed?.binDir || null };
  let writable = false;
  if (action) {
    try {
      if (managed) {
        accessSync(managed.managedRoot, fsConstants.W_OK);
        accessSync(managed.versionsDir, fsConstants.W_OK);
        if (existsSync(managed.binDir)) accessSync(managed.binDir, fsConstants.W_OK);
      } else {
        accessSync(dirname(lexicalRoot), fsConstants.W_OK);
        if (binDir && existsSync(binDir)) {
          accessSync(binDir, fsConstants.W_OK);
        }
      }
      writable = true;
    } catch {}
  }
  return {
    method,
    package_root: canonicalRoot,
    package_json_path: join(lexicalRoot, "package.json"),
    managed_root: managed?.managedRoot || null,
    active_slot_version: managed?.slotVersion || null,
    npm_prefix: npmPrefix,
    bin_dir: binDir,
    linked,
    writable,
    command: action?.command || null,
    args: action?.args || [],
    command_string: action ? (action.display || [action.command, ...action.args].join(" ")) : null,
  };
}

export function readInstalledVersion(installContext) {
  if (installContext?.method === "managed" && installContext?.managed_root) {
    return readActiveManagedVersion(installContext.managed_root);
  }
  const path = installContext?.package_json_path
    || (installContext?.package_root ? join(installContext.package_root, "package.json") : null);
  if (!path) return null;
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return typeof value?.version === "string" ? value.version.trim() : null;
  } catch {
    return null;
  }
}
