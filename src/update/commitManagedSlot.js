#!/usr/bin/env node

import { join } from "node:path";
import { verifyPackageIntegrity } from "../utils/installIntegrity.js";
import { buildUpdateInstallerEnv, healMissingPlatformPackages } from "./coordinator.js";
import { commitStagedSlot } from "./managedSlots.js";

function parseArgs(argv) {
  const result = {
    managedRoot: null,
    stagingDir: null,
    expectedVersion: null,
    json: false,
    healMissing: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--managed-root" && i + 1 < argv.length) {
      result.managedRoot = argv[++i];
    } else if (arg.startsWith("--managed-root=")) {
      result.managedRoot = arg.slice("--managed-root=".length);
    } else if (arg === "--staging-dir" && i + 1 < argv.length) {
      result.stagingDir = argv[++i];
    } else if (arg.startsWith("--staging-dir=")) {
      result.stagingDir = arg.slice("--staging-dir=".length);
    } else if (arg === "--expected-version" && i + 1 < argv.length) {
      result.expectedVersion = argv[++i];
    } else if (arg.startsWith("--expected-version=")) {
      result.expectedVersion = arg.slice("--expected-version=".length);
    } else if (arg === "--json") {
      result.json = true;
    } else if (arg === "--no-heal") {
      result.healMissing = false;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return result;
}

async function run() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.managedRoot || !options.stagingDir) {
    throw new Error("Usage: commitManagedSlot.js --managed-root <dir> --staging-dir <dir> [--expected-version <ver>] [--json]");
  }
  if (options.healMissing) {
    const stagedPkgRoot = join(options.stagingDir, "node_modules", "@originrouter", "cli");
    await healMissingPlatformPackages({
      packageRoot: stagedPkgRoot,
      prefixDir: options.stagingDir,
      command: "npm",
      env: buildUpdateInstallerEnv(process.env, { clearNpmPrefix: true }),
      integrityCheckFn: verifyPackageIntegrity,
    });
  }
  const committed = commitStagedSlot(options.managedRoot, options.stagingDir, {
    expectedVersion: options.expectedVersion && options.expectedVersion !== "latest"
      ? options.expectedVersion
      : null,
  });
  if (options.json) {
    console.log(JSON.stringify(committed, null, 2));
  } else {
    console.log(committed.version);
  }
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
