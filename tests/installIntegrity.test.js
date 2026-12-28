import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  claudeSdkPlatformPackageCandidates,
  detectDuplicateOriginRouterInstalls,
  detectWindowsGitBash,
  findFallbackClaudeExecutable,
  inspectClaudeSdkBinary,
  resolveClaudeSdkExecutable,
  verifyPackageIntegrity,
} from "../src/utils/installIntegrity.js";
import {
  buildUpdateInstallerEnv,
  healMissingPlatformPackages,
  installLatestVersion,
  isTransientInstallError,
  runInstallerWithRetry,
  shouldStartServiceAfterUpdate,
} from "../src/update/coordinator.js";
import { serviceUserStoppedMarkerPath } from "../src/commands/service.js";
import {
  createStagingDir,
  verifyStagedSlot,
} from "../src/update/managedSlots.js";
import { ManagedAgentSupervisor } from "../src/daemon/managedAgentSupervisor.js";
import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import { VERSION } from "../src/constants.js";

function makeFakeCliWithSdk(root, {
  sdkVersion = "0.3.333",
  platformPkg = null,
  binaryName = "claude.exe",
} = {}) {
  const pkgRoot = join(root, "node_modules", "@originrouter", "cli");
  const sdkRoot = join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  mkdirSync(join(pkgRoot, "bin"), { recursive: true });
  mkdirSync(sdkRoot, { recursive: true });
  writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({
    name: "@originrouter/cli",
    version: VERSION,
    dependencies: {
      "@anthropic-ai/claude-agent-sdk": "^0.3.161",
    },
  }));
  writeFileSync(join(pkgRoot, "bin", "originrouter.js"), `console.log(${JSON.stringify(VERSION)});\n`);
  writeFileSync(join(sdkRoot, "package.json"), JSON.stringify({
    name: "@anthropic-ai/claude-agent-sdk",
    version: sdkVersion,
    main: "sdk.mjs",
    exports: {
      ".": { default: "./sdk.mjs" },
    },
    claudeCodeVersion: "2.1.333",
    optionalDependencies: {
      "@anthropic-ai/claude-agent-sdk-win32-x64": sdkVersion,
      "@anthropic-ai/claude-agent-sdk-darwin-arm64": sdkVersion,
    },
  }));
  writeFileSync(join(sdkRoot, "sdk.mjs"), "export function query() {}\n");
  if (platformPkg) {
    const platDir = join(root, "node_modules", ...platformPkg.split("/"));
    mkdirSync(platDir, { recursive: true });
    writeFileSync(join(platDir, "package.json"), JSON.stringify({
      name: platformPkg,
      version: sdkVersion,
    }));
    writeFileSync(join(platDir, binaryName), "");
  }
  return pkgRoot;
}

test("verifyPackageIntegrity passes against the real installed workspace dependencies", () => {
  const result = verifyPackageIntegrity(undefined, {
    loadNative: true,
    allowFallbackClaude: false,
  });
  assert.equal(result.ok, true, result.summary);
  assert.deepEqual(result.missingPackages, []);
  const names = result.checks.map((item) => item.name);
  assert.ok(names.includes("better-sqlite3"));
  assert.ok(names.includes("node-pty"));
  assert.ok(names.includes("claude-agent-sdk"));
});

test("claudeSdkPlatformPackageCandidates resolves expected platform packages", () => {
  assert.deepEqual(
    claudeSdkPlatformPackageCandidates({ currentPlatform: "win32", currentArch: "x64" }),
    [{
      packageName: "@anthropic-ai/claude-agent-sdk-win32-x64",
      binaryName: "claude.exe",
      subpath: "@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe",
    }],
  );
  assert.deepEqual(
    claudeSdkPlatformPackageCandidates({ currentPlatform: "darwin", currentArch: "arm64" }),
    [{
      packageName: "@anthropic-ai/claude-agent-sdk-darwin-arm64",
      binaryName: "claude",
      subpath: "@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
    }],
  );
  const musl = claudeSdkPlatformPackageCandidates({ currentPlatform: "linux", currentArch: "x64", isMusl: true });
  assert.equal(musl[0].packageName, "@anthropic-ai/claude-agent-sdk-linux-x64-musl");
});

test("inspectClaudeSdkBinary and resolveClaudeSdkExecutable detect bundled binary and unwrap Windows fallback claude.exe", () => {
  const root = mkdtempSync(join(tmpdir(), "or-integrity-sdk-"));
  try {
    // 1. Missing bundled binary, no fallback -> binary_missing with exact versioned spec
    const missingRoot = join(root, "missing");
    const pkgRootMissing = makeFakeCliWithSdk(missingRoot, { sdkVersion: "0.3.333" });
    const inspected = inspectClaudeSdkBinary({
      packageRoot: pkgRootMissing,
      currentPlatform: "win32",
      currentArch: "x64",
    });
    assert.equal(inspected.sdkInstalled, true);
    assert.equal(inspected.sdkVersion, "0.3.333");
    assert.equal(inspected.expectedPackageSpec, "@anthropic-ai/claude-agent-sdk-win32-x64@0.3.333");
    assert.equal(inspected.bundledBinaryPath, null);

    const unresolved = resolveClaudeSdkExecutable({
      packageRoot: pkgRootMissing,
      currentPlatform: "win32",
      currentArch: "x64",
      env: { PATH: "" },
      homeDir: join(root, "empty-home"),
    });
    assert.equal(unresolved.ok, false);
    assert.equal(unresolved.source, "binary_missing");

    // 2. Fallback unwraps global npm claude.cmd -> claude-code-win32-x64/claude.exe (never .cmd/.cjs)
    const npmPrefix = join(root, "npm-global");
    const nativeExe = join(
      npmPrefix,
      "node_modules",
      "@anthropic-ai",
      "claude-code",
      "node_modules",
      "@anthropic-ai",
      "claude-code-win32-x64",
      "claude.exe",
    );
    mkdirSync(join(npmPrefix, "node_modules", "@anthropic-ai", "claude-code", "node_modules", "@anthropic-ai", "claude-code-win32-x64"), { recursive: true });
    writeFileSync(join(npmPrefix, "claude.cmd"), "@echo off\r\n");
    writeFileSync(join(npmPrefix, "node_modules", "@anthropic-ai", "claude-code", "cli-wrapper.cjs"), "");
    writeFileSync(nativeExe, "");

    const fallback = findFallbackClaudeExecutable({
      env: { Path: npmPrefix, PATHEXT: ".EXE;.CMD" },
      currentPlatform: "win32",
      currentArch: "x64",
      homeDir: join(root, "empty-home"),
    });
    assert.equal(fallback, nativeExe);

    const resolvedFallback = resolveClaudeSdkExecutable({
      packageRoot: pkgRootMissing,
      env: { Path: npmPrefix, PATHEXT: ".EXE;.CMD" },
      currentPlatform: "win32",
      currentArch: "x64",
      homeDir: join(root, "empty-home"),
    });
    assert.equal(resolvedFallback.ok, true);
    assert.equal(resolvedFallback.source, "fallback");
    assert.equal(resolvedFallback.path, nativeExe);

    // 3. Bundled binary present -> source: "bundled"
    const bundledRoot = join(root, "bundled");
    const pkgRootBundled = makeFakeCliWithSdk(bundledRoot, {
      sdkVersion: "0.3.333",
      platformPkg: "@anthropic-ai/claude-agent-sdk-win32-x64",
      binaryName: "claude.exe",
    });
    const resolvedBundled = resolveClaudeSdkExecutable({
      packageRoot: pkgRootBundled,
      currentPlatform: "win32",
      currentArch: "x64",
    });
    assert.equal(resolvedBundled.ok, true);
    assert.equal(resolvedBundled.source, "bundled");
    assert.ok(resolvedBundled.path.endsWith("claude.exe"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspectClaudeSdkBinary and verifyPackageIntegrity reject mismatched platform binary versions", () => {
  const root = mkdtempSync(join(tmpdir(), "or-integrity-mismatch-"));
  try {
    const pkgRoot = makeFakeCliWithSdk(root, { sdkVersion: "0.3.333" });
    // Install an outdated platform binary package (like 0.3.161 under 0.3.333 SDK).
    const platDir = join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk-win32-x64");
    mkdirSync(platDir, { recursive: true });
    writeFileSync(join(platDir, "package.json"), JSON.stringify({
      name: "@anthropic-ai/claude-agent-sdk-win32-x64",
      version: "0.3.161",
    }));
    writeFileSync(join(platDir, "claude.exe"), "");

    const inspected = inspectClaudeSdkBinary({
      packageRoot: pkgRoot,
      currentPlatform: "win32",
      currentArch: "x64",
    });
    assert.equal(inspected.bundledBinaryPath, null);
    assert.equal(inspected.versionMismatch, true);
    assert.equal(inspected.bundledBinaryVersion, "0.3.161");
    assert.equal(inspected.expectedPackageSpec, "@anthropic-ai/claude-agent-sdk-win32-x64@0.3.333");

    const check = verifyPackageIntegrity(pkgRoot, {
      currentPlatform: "win32",
      currentArch: "x64",
      loadNative: false,
      allowFallbackClaude: false,
    });
    assert.equal(check.ok, false);
    assert.match(check.summary, /0\.3\.161 does not match required @anthropic-ai\/claude-agent-sdk-win32-x64@0\.3\.333/);
    assert.deepEqual(check.missingPackages, ["@anthropic-ai/claude-agent-sdk-win32-x64@0.3.333"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifyPackageIntegrity and verifyStagedSlot reject missing optional SDK binary and report missing spec", () => {
  const root = mkdtempSync(join(tmpdir(), "or-integrity-slot-"));
  try {
    const stagingDir = createStagingDir(root, VERSION);
    const pkgRoot = makeFakeCliWithSdk(stagingDir, { sdkVersion: "0.3.333" });

    const check = verifyPackageIntegrity(pkgRoot, {
      currentPlatform: "win32",
      currentArch: "x64",
      loadNative: false,
      allowFallbackClaude: false,
    });
    assert.equal(check.ok, false);
    assert.deepEqual(check.missingPackages, ["@anthropic-ai/claude-agent-sdk-win32-x64@0.3.333"]);

    assert.throws(
      () => verifyStagedSlot(stagingDir, {
        expectedVersion: VERSION,
        platformName: "win32",
        archName: "x64",
        loadNative: false,
        smokeTestFn: () => ({ ok: true, version: VERSION }),
      }),
      (error) => error.code === "UPDATE_INTEGRITY_FAILED"
        && error.missingPackages?.includes("@anthropic-ai/claude-agent-sdk-win32-x64@0.3.333"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildUpdateInstallerEnv enforces optionalDependencies and preserves proxy settings", () => {
  const env = buildUpdateInstallerEnv({
    HTTP_PROXY: "http://127.0.0.1:7890",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    npm_config_omit: "optional",
    NPM_CONFIG_OMIT: "optional",
    npm_config_prefix: "/stale/prefix",
  }, { clearNpmPrefix: true });

  assert.equal(env.HTTP_PROXY, "http://127.0.0.1:7890");
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(env.npm_config_include, "optional");
  assert.equal(env.npm_config_omit, undefined);
  assert.equal(env.NPM_CONFIG_OMIT, undefined);
  assert.equal(env.npm_config_prefix, undefined);
});

test("healMissingPlatformPackages explicitly installs missing platform binary with --include=optional", async () => {
  const root = mkdtempSync(join(tmpdir(), "or-heal-missing-"));
  try {
    const pkgRoot = makeFakeCliWithSdk(root, { sdkVersion: "0.3.333" });
    const calls = [];
    const result = await healMissingPlatformPackages({
      packageRoot: pkgRoot,
      prefixDir: root,
      command: "npm",
      currentPlatform: "win32",
      env: { ORIGINROUTER_NO_PROXY: "1" },
      integrityCheckFn: (targetRoot, opts) => verifyPackageIntegrity(targetRoot, {
        ...opts,
        currentPlatform: "win32",
        currentArch: "x64",
        loadNative: false,
      }),
      spawnFn: (cmd, args, opts) => {
        calls.push({ cmd, args, env: opts.env });
        // Simulate npm installing the missing optional binary package into prefixDir.
        const platDir = join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk-win32-x64");
        mkdirSync(platDir, { recursive: true });
        writeFileSync(join(platDir, "package.json"), JSON.stringify({
          name: "@anthropic-ai/claude-agent-sdk-win32-x64",
          version: "0.3.333",
        }));
        writeFileSync(join(platDir, "claude.exe"), "");
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });

    assert.equal(result.healed, true);
    assert.equal(result.integrity.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "npm");
    assert.ok(calls[0].args.includes("--include=optional"));
    assert.ok(calls[0].args.includes("@anthropic-ai/claude-agent-sdk-win32-x64@0.3.333"));
    assert.equal(calls[0].env.npm_config_include, "optional");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installLatestVersion reports incomplete deps on already_current and repairs them when repair=true", async () => {
  const root = mkdtempSync(join(tmpdir(), "or-update-repair-"));
  try {
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { recursive: true });
    const pkgRoot = makeFakeCliWithSdk(root, { sdkVersion: "0.3.333" });
    const installContext = {
      method: "npm",
      package_root: pkgRoot,
      package_json_path: join(pkgRoot, "package.json"),
      managed_root: null,
      npm_prefix: root,
      writable: true,
      command: "npm",
      args: ["install", "--global", "@originrouter/cli@latest"],
    };

    // Background automatic check reports incomplete deps without unexpectedly mutating.
    const checkOnly = await installLatestVersion({
      stateDir,
      installContext,
      forceCheck: false,
      automatic: true,
      currentPlatform: "win32",
      integrityCheckFn: (targetRoot, opts) => verifyPackageIntegrity(targetRoot, {
        ...opts,
        currentPlatform: "win32",
        currentArch: "x64",
        loadNative: false,
      }),
    });
    assert.equal(checkOnly.reason, "already_current");
    assert.equal(checkOnly.integrity_ok, false);
    assert.deepEqual(checkOnly.missing_packages, ["@anthropic-ai/claude-agent-sdk-win32-x64@0.3.333"]);

    // Manual `or update` automatically self-heals incomplete deps without requiring a second command.
    const repairCalls = [];
    let stagedCli;
    const repaired = await installLatestVersion({
      stateDir,
      installContext,
      forceCheck: false,
      automatic: false,
      currentPlatform: "win32",
      serviceInstalledFn: () => false,
      readInstalledVersionFn: () => VERSION,
      integrityCheckFn: (targetRoot, opts) => verifyPackageIntegrity(targetRoot, {
        ...opts,
        currentPlatform: "win32",
        currentArch: "x64",
        loadNative: false,
      }),
      spawnFn: (cmd, args) => {
        repairCalls.push({ cmd, args });
        if (args.includes("--global")) {
          const stageDir = args[args.indexOf("--prefix") + 1];
          stagedCli = join(stageDir, "node_modules", "@originrouter", "cli");
          cpSync(pkgRoot, stagedCli, { recursive: true });
          cpSync(join(root, "node_modules", "@anthropic-ai"), join(stagedCli, "node_modules", "@anthropic-ai"),
            { recursive: true });
        }
        if (args.includes("@anthropic-ai/claude-agent-sdk-win32-x64@0.3.333")) {
          const prefixIdx = args.indexOf("--prefix");
          const targetPrefix = prefixIdx >= 0 ? args[prefixIdx + 1] : root;
          assert.equal(realpathSync(targetPrefix), realpathSync(stagedCli));
          const platDir = join(targetPrefix, "node_modules", "@anthropic-ai", "claude-agent-sdk-win32-x64");
          mkdirSync(platDir, { recursive: true });
          writeFileSync(join(platDir, "package.json"), JSON.stringify({
            name: "@anthropic-ai/claude-agent-sdk-win32-x64",
            version: "0.3.333",
          }));
          writeFileSync(join(platDir, "claude.exe"), "");
        }
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });
    assert.equal(repaired.updated, true);
    assert.equal(repaired.repaired, true);
    assert.equal(repaired.integrity_repaired, true);
    assert.equal(repaired.staged_swap, true);
    assert.equal(existsSync(join(pkgRoot, "node_modules", "@anthropic-ai", "claude-agent-sdk-win32-x64", "claude.exe")), true);
    assert.ok(repairCalls.some((c) => c.args.includes("@anthropic-ai/claude-agent-sdk-win32-x64@0.3.333")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runInstallerWithRetry retries transient network errors and never retries interrupts or EACCES", async () => {
  assert.equal(isTransientInstallError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })), true);
  assert.equal(isTransientInstallError(Object.assign(new Error("interrupted"), { code: "UPDATE_INTERRUPTED" })), false);
  assert.equal(isTransientInstallError(Object.assign(new Error("denied"), { code: "EACCES" })), false);

  let attempts = 0;
  await runInstallerWithRetry("npm", ["install"], {
    maxRetries: 2,
    retryDelayMs: 0,
    progressStream: null,
    spawnFn: () => {
      attempts += 1;
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => {
        if (attempts === 1) {
          child.stderr.emit("data", Buffer.from("npm ERR! network ECONNRESET\n"));
          child.emit("exit", 1, null);
        } else {
          child.emit("exit", 0, null);
        }
      });
      return child;
    },
  });
  assert.equal(attempts, 2);

  let permAttempts = 0;
  await assert.rejects(
    () => runInstallerWithRetry("npm", ["install"], {
      maxRetries: 2,
      retryDelayMs: 0,
      progressStream: null,
      spawnFn: () => {
        permAttempts += 1;
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("error", Object.assign(new Error("permission denied"), { code: "EACCES" })));
        return child;
      },
    }),
    { code: "EACCES" },
  );
  assert.equal(permAttempts, 1);
});

test("detectWindowsGitBash checks explicit CLAUDE_CODE_GIT_BASH_PATH and PATH on Windows", () => {
  assert.deepEqual(detectWindowsGitBash({ currentPlatform: "darwin" }), {
    applicable: false,
    available: true,
    path: null,
  });

  const root = mkdtempSync(join(tmpdir(), "or-git-bash-"));
  try {
    const fakeBash = join(root, "bash.exe");
    writeFileSync(fakeBash, "");
    const viaEnv = detectWindowsGitBash({
      currentPlatform: "win32",
      env: { CLAUDE_CODE_GIT_BASH_PATH: fakeBash },
    });
    assert.equal(viaEnv.available, true);
    assert.equal(viaEnv.path, fakeBash);

    const viaPath = detectWindowsGitBash({
      currentPlatform: "win32",
      env: { Path: root, PATHEXT: ".EXE;.CMD" },
    });
    assert.equal(viaPath.available, true);
    assert.equal(viaPath.path, fakeBash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detectDuplicateOriginRouterInstalls detects conflicting managed and legacy global copies", () => {
  const root = mkdtempSync(join(tmpdir(), "or-dup-bin-"));
  try {
    const dirA = join(root, "managed-bin");
    const dirB = join(root, "npm-global");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    writeFileSync(join(dirA, "originrouter.cmd"), "@echo off\r\n");
    writeFileSync(join(dirB, "originrouter.cmd"), "@echo off\r\n");

    const dup = detectDuplicateOriginRouterInstalls({
      env: { Path: `${dirA};${dirB}` },
      currentPlatform: "win32",
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.active, join(dirA, "originrouter.cmd"));
    assert.equal(dup.installations.length, 2);

    const single = detectDuplicateOriginRouterInstalls({
      env: { Path: dirA },
      currentPlatform: "win32",
    });
    assert.equal(single.duplicate, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ManagedAgentSupervisor captures child stderr and surfaces startup failure to registry", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "or-sup-stderr-"));
  const prevHome = process.env.ORIGINROUTER_HOME;
  process.env.ORIGINROUTER_HOME = stateDir;
  try {
    const catalog = new AgentCatalog({ stateDir });
    catalog.upsertSession({
      sessionId: "seed",
      agent: "claude",
      deviceId: "dev-1",
      cwd: stateDir,
      workspaceTrusted: true,
      status: "completed",
    });
    const workspace = catalog.listWorkspaces()[0];
    const events = [];
    let unregistered = null;
    const fakeRegistry = {
      registerLaunching: () => {},
      sessionFacts: () => ({ status: "starting" }),
      appendEvent: (_sessionId, event) => events.push(event),
      unregister: (sessionId, opts) => { unregistered = { sessionId, opts }; },
    };

    let spawnedChild;
    const supervisor = new ManagedAgentSupervisor({
      catalog,
      registry: fakeRegistry,
      deviceId: "dev-1",
      relayUrl: "https://relay.example.test",
      spawnFn: (_cmd, _args, opts) => {
        assert.deepEqual(opts.stdio, ["ignore", "ignore", "pipe"]);
        spawnedChild = new EventEmitter();
        spawnedChild.pid = 9999;
        spawnedChild.unref = () => {};
        spawnedChild.stderr = new EventEmitter();
        queueMicrotask(() => spawnedChild.emit("spawn"));
        return spawnedChild;
      },
    });

    await supervisor.start({
      launchId: "launch-stderr-1",
      sessionId: "sess-stderr-1",
      conversationId: "conv-stderr-1",
      runId: "run-stderr-1",
      agentType: "claude",
      workspaceId: workspace.workspace_id,
      initialMessage: "hello",
    });

    const origErr = console.error;
    const logged = [];
    console.error = (...args) => logged.push(args.join(" "));
    try {
      spawnedChild.stderr.emit("data", Buffer.from("Native CLI binary for win32-x64 not found.\n"));
      spawnedChild.emit("exit", 1, null);
    } finally {
      console.error = origErr;
    }

    assert.ok(logged.some((line) => line.includes("Native CLI binary for win32-x64 not found.")));
    assert.ok(events.some((e) => e.type === "session.error" && e.message.includes("Native CLI binary for win32-x64 not found.")));
    assert.ok(events.some((e) => e.type === "agent.task.failed" && e.error.includes("Native CLI binary for win32-x64 not found.")));
    assert.equal(unregistered?.opts?.status, "failed");
    catalog.close();
  } finally {
    if (prevHome === undefined) delete process.env.ORIGINROUTER_HOME;
    else process.env.ORIGINROUTER_HOME = prevHome;
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("shouldStartServiceAfterUpdate recovers unexpectedly dead daemon while respecting user stop", async () => {
  const root = mkdtempSync(join(tmpdir(), "or-update-stop-intent-"));
  try {
    // Never started (no daemon.state.json): stay stopped.
    assert.equal(shouldStartServiceAfterUpdate({ stateDir: root, daemonRunning: false, automatic: false }), false);

    // Dead PID in daemon.state.json with NO user-stop marker: recover on manual update, not automatic.
    writeFileSync(join(root, "daemon.state.json"), JSON.stringify({ pid: 99999999, localApiPort: 7437 }));
    assert.equal(shouldStartServiceAfterUpdate({ stateDir: root, daemonRunning: false, automatic: false }), true);
    assert.equal(shouldStartServiceAfterUpdate({ stateDir: root, daemonRunning: false, automatic: true }), false);

    // A running daemon without a user-stop request is restarted automatically.
    assert.equal(shouldStartServiceAfterUpdate({ stateDir: root, daemonRunning: true, automatic: true }), true);

    // A user can request a stop while the old process is still shutting down.
    writeFileSync(serviceUserStoppedMarkerPath(root), "2026-12-03T00:00:00Z\n");
    assert.equal(shouldStartServiceAfterUpdate({ stateDir: root, daemonRunning: false, automatic: false }), false);
    assert.equal(shouldStartServiceAfterUpdate({ stateDir: root, daemonRunning: true, automatic: true }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installLatestVersion self-heals unexpectedly dead daemon during manual update and respects user stop", async () => {
  const root = mkdtempSync(join(tmpdir(), "or-update-recover-daemon-"));
  try {
    const pkgRoot = join(root, "global", "node_modules", "@originrouter", "cli");
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ name: "@originrouter/cli", version: "9.9.9" }));
    const installContext = {
      method: "npm",
      command: "npm",
      args: ["install", "--global", "@originrouter/cli@latest"],
      package_root: pkgRoot,
      package_json_path: join(pkgRoot, "package.json"),
      writable: true,
    };

    // Case 1: Daemon died unexpectedly (stale dead PID, no user-stop marker) -> manual update recovers it.
    const deadStateDir = join(root, "dead-state");
    mkdirSync(deadStateDir, { recursive: true });
    writeFileSync(join(deadStateDir, "update-state.json"), JSON.stringify({ latest_version: "9.9.9", latest_channel: "stable" }));
    writeFileSync(join(deadStateDir, "daemon.state.json"), JSON.stringify({ pid: 99999999, localApiPort: 7437 }));
    let deadRefreshOpts = null;
    const recovered = await installLatestVersion({
      stateDir: deadStateDir,
      installContext,
      forceCheck: false,
      automatic: false,
      serviceInstalledFn: () => true,
      readInstalledVersionFn: () => "9.9.9",
      integrityCheckFn: () => ({ ok: true, missingPackages: [], checks: [] }),
      refreshServiceFn: async (opts) => { deadRefreshOpts = opts; },
      spawnFn: () => {
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });
    assert.equal(deadRefreshOpts?.start, true);
    assert.equal(recovered.service_restarted, true);
    assert.equal(recovered.service_recovered, true);

    // Case 2: User explicitly ran `service stop` -> update respects stop marker and does not start.
    const stoppedStateDir = join(root, "stopped-state");
    mkdirSync(stoppedStateDir, { recursive: true });
    writeFileSync(join(stoppedStateDir, "update-state.json"), JSON.stringify({ latest_version: "9.9.9", latest_channel: "stable" }));
    writeFileSync(join(stoppedStateDir, "daemon.state.json"), JSON.stringify({ pid: 99999999, localApiPort: 7437 }));
    writeFileSync(serviceUserStoppedMarkerPath(stoppedStateDir), "2026-12-03T00:00:00Z\n");
    let stoppedRefreshOpts = null;
    const keptStopped = await installLatestVersion({
      stateDir: stoppedStateDir,
      installContext,
      forceCheck: false,
      automatic: false,
      serviceInstalledFn: () => true,
      readInstalledVersionFn: () => "9.9.9",
      integrityCheckFn: () => ({ ok: true, missingPackages: [], checks: [] }),
      refreshServiceFn: async (opts) => { stoppedRefreshOpts = opts; },
      spawnFn: () => {
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });
    assert.equal(stoppedRefreshOpts?.start, false);
    assert.equal(keptStopped.service_restarted, false);
    assert.equal(keptStopped.service_recovered, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
