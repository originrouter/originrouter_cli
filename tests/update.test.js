import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { cachedUpdateStatus, checkForUpdate, isUpdateCheckDisabledByEnv, resolveNpmLatestUrl, updateCheckIsDue } from "../src/update/checker.js";
import {
  forceStopUpdateActivity,
  inspectUpdateActivity,
  installLatestVersion,
  performInProcessManagedRestartUpdate,
  stageManagedUpdate,
  refreshInstalledService,
  reopenStoppedUpdateActivity,
  rollbackManagedUpdate,
  runInstaller,
  stopInstalledService,
} from "../src/update/coordinator.js";
import { writeApiToken } from "../src/persistence/authToken.js";
import { detectInstallContext, readInstalledVersion } from "../src/update/installContext.js";
import {
  commitStagedSlot,
  confirmActiveManagedVersionVerified,
  switchManagedSlot,
  createStagingDir,
  listInstalledManagedVersions,
  managedLayout,
  readActiveManagedState,
  readActiveManagedVersion,
} from "../src/update/managedSlots.js";
import { spawnDetachedUpdate } from "../src/update/detached.js";
import { DaemonUpdateScheduler } from "../src/update/daemonUpdater.js";
import { renderUpdatePrompt, updateSelectionForKey } from "../src/update/prompt.js";
import { compareSemver, isNewerVersion } from "../src/update/semver.js";
import { setUpdateChannel, setUpdateMode, updateModeFromConfig } from "../src/update/settings.js";
import {
  acquireUpdateLock,
  dismissUpdateVersion,
  isUpdateLockActive,
  readUpdateLock,
  readUpdateState,
  updateLockPath,
  writeUpdateState,
} from "../src/update/state.js";
import {
  formatDeferredUpdateLines,
  handleStartupUpdate,
  handleUpdateCommand,
  isUnattendedSessionLaunch,
  refreshCompletionAfterUpdate,
} from "../src/commands/update.js";
import { parseAgentWorkspaceArgs } from "../src/commands/agentWorkspace/args.js";
import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";
import { ManagedAgentSupervisor } from "../src/daemon/managedAgentSupervisor.js";
import { VERSION } from "../src/constants.js";

const root = mkdtempSync(join(tmpdir(), "originrouter-update-test-"));

try {
  assert.equal(compareSemver("0.2.1", "0.2.0"), 1);
  assert.equal(compareSemver("0.2.1-beta.1", "0.2.1"), -1);
  assert.equal(compareSemver("v1.0.0", "1.0.0"), 0);
  assert.equal(isNewerVersion("0.3.0", "0.2.9"), true);
  assert.equal(compareSemver("invalid", "0.2.1"), null);

  assert.equal(updateModeFromConfig({}), "manual");
  assert.equal(updateModeFromConfig({ updates: { mode: "prompt" } }), "manual");
  assert.equal(setUpdateMode({}, "prompt").updates.mode, "manual");
  assert.equal(setUpdateChannel({}, "beta").updates.channel, "beta");
  assert.throws(() => setUpdateChannel({}, "nightly"), /stable or beta/);
  assert.equal(updateModeFromConfig(setUpdateMode({}, "auto")), "auto");
  assert.throws(() => setUpdateMode({}, "sometimes"), /auto, manual, or off/);

  const stateDir = join(root, "state");
  writeUpdateState(stateDir, { latest_version: "0.2.2" });
  assert.equal(readUpdateState(stateDir).latest_version, "0.2.2");
  assert.equal(cachedUpdateStatus({ stateDir }).latest_version, null);
  assert.equal(updateCheckIsDue({ latest_version: "0.2.2", last_checked_at: new Date().toISOString() }, { channel: "stable" }), true);
  dismissUpdateVersion(stateDir, "0.2.2");
  assert.equal(readUpdateState(stateDir).dismissed_version, "0.2.2");

  const lock = acquireUpdateLock(stateDir);
  assert.throws(() => acquireUpdateLock(stateDir), (error) => error.code === "UPDATE_LOCKED");
  lock.release();
  const secondLock = acquireUpdateLock(stateDir);
  secondLock.release();
  const oldLiveLock = acquireUpdateLock(stateDir, {
    now: new Date("2026-08-01T00:00:00.000Z"),
  });
  assert.throws(
    () => acquireUpdateLock(stateDir, {
      now: new Date("2026-08-02T00:00:00.000Z"),
      staleMs: 1_000,
    }),
    (error) => error.code === "UPDATE_LOCKED",
  );
  oldLiveLock.release();

  const npmRoot = join(root, "global", "node_modules", "@originrouter", "cli");
  mkdirSync(npmRoot, { recursive: true });
  // Keep this shared fixture on the non-staged global npm path on both POSIX and
  // Windows (win32 treats any parent of node_modules as a valid npm_prefix, while
  // POSIX requires .../lib/node_modules). Staged npm updates are tested below with
  // posixCtx and in tests/npmStagedUpdate.test.js.
  const npmContext = {
    ...detectInstallContext({
      packageRoot: npmRoot,
      entryPath: join(npmRoot, "bin", "originrouter.js"),
    }),
    npm_prefix: null,
  };
  assert.equal(npmContext.method, "npm");
  assert.deepEqual(npmContext.args, ["install", "--global", "@originrouter/cli@latest"]);

  const sourceRoot = join(root, "source");
  mkdirSync(join(sourceRoot, ".git"), { recursive: true });
  const sourceContext = detectInstallContext({
    packageRoot: sourceRoot,
    entryPath: join(sourceRoot, "bin", "originrouter.js"),
  });
  assert.equal(sourceContext.method, "source");
  assert.equal(sourceContext.command, null);

  const checkedAt = new Date("2026-08-23T10:00:00.000Z");
  const checkDir = join(root, "check");
  const checked = await checkForUpdate({
    stateDir: checkDir,
    currentVersion: "0.2.1",
    installContext: npmContext,
    now: checkedAt,
    force: true,
    fetchFn: async () => ({ ok: true, json: async () => ({ version: "0.2.2" }) }),
  });
  assert.equal(checked.update_available, true);
  assert.equal(checked.latest_version, "0.2.2");
  assert.equal(updateCheckIsDue(readUpdateState(checkDir), {
    now: new Date("2026-08-23T10:59:00.000Z"),
  }), false);
  assert.equal(updateCheckIsDue(readUpdateState(checkDir), {
    now: new Date("2026-08-23T11:00:00.000Z"),
  }), true);

  const failureDir = join(root, "failure");
  let failureTime = checkedAt;
  for (const minutes of [5, 15, 60, 60]) {
    await assert.rejects(
      () => checkForUpdate({
        stateDir: failureDir,
        now: failureTime,
        fetchFn: async () => ({ ok: false, status: 503 }),
      }),
      (error) => error.code === "UPDATE_CHECK_FAILED",
    );
    const state = readUpdateState(failureDir);
    assert.equal(updateCheckIsDue(state, { now: failureTime }), false);
    failureTime = new Date(failureTime.getTime() + minutes * 60_000);
    assert.equal(state.next_check_after, failureTime.toISOString());
    assert.equal(updateCheckIsDue(state, { now: failureTime }), true);
  }
  assert.equal(readUpdateState(failureDir).last_checked_at, undefined);
  await checkForUpdate({
    stateDir: failureDir, now: failureTime,
    fetchFn: async () => ({ ok: true, json: async () => ({ version: "0.8.1" }) }),
  });
  assert.equal(readUpdateState(failureDir).consecutive_check_failures, 0);
  for (const [latest, beta, expected] of [
    ["0.8.1", "0.8.1-beta.2", "0.8.1"],
    ["0.8.0", "0.8.1-beta.2", "0.8.1-beta.2"],
    ["0.8.1", null, "0.8.1"],
  ]) {
    const betaStatus = await checkForUpdate({
      stateDir: checkDir, config: { updates: { channel: "beta" } }, force: true,
      fetchFn: async (url) => {
        const version = url.endsWith("/beta") ? beta : latest;
        return version ? { ok: true, json: async () => ({ version }) } : { ok: false, status: 404 };
      },
    });
    assert.equal(betaStatus.latest_version, expected);
    assert.equal(cachedUpdateStatus({ stateDir: checkDir }).latest_version, null);
  }
  for (const env of [{ CI: "true" }, { NO_UPDATE_NOTIFIER: "1" }, { ORIGINROUTER_DISABLE_UPDATE_CHECK: "1" }]) {
    assert.equal(isUpdateCheckDisabledByEnv(env), true);
  }

  assert.match(
    renderUpdatePrompt({ currentVersion: "0.2.1", latestVersion: "0.2.2" }),
    /Skip until next version/,
  );
  assert.deepEqual(updateSelectionForKey("update", { name: "down" }), {
    done: false,
    selection: "skip",
  });
  assert.deepEqual(updateSelectionForKey("skip", { name: "return" }), {
    done: true,
    selection: "skip",
  });
  assert.deepEqual(updateSelectionForKey("update", {}, "3"), {
    done: true,
    selection: "dismiss",
  });

  const startupDir = join(root, "startup");
  writeUpdateState(startupDir, {
    latest_version: "9.9.9",
    latest_channel: "stable",
    last_checked_at: checkedAt.toISOString(),
  });
  const noticeLines = [];
  const detached = [];
  const startupOptions = {
    stateDir: startupDir,
    config: { updates: { mode: "prompt" } },
    installContext: npmContext,
    env: {},
    stderr: { isTTY: true, write: (line) => noticeLines.push(line) },
    spawnFn: (...args) => {
      detached.push(args);
      return { on() {}, unref() {} };
    },
  };
  assert.equal(handleStartupUpdate({ ...startupOptions, now: checkedAt }).continue, true);
  assert.equal(handleStartupUpdate({ ...startupOptions, now: new Date(checkedAt.getTime() + 1) }).continue, true);
  assert.equal(noticeLines.length, 1);
  assert.match(noticeLines[0], /Update available: .* → 9\.9\.9/);
  const afterCooldown = new Date(checkedAt.getTime() + 12 * 60 * 60_000);
  assert.equal(handleStartupUpdate({ ...startupOptions, now: afterCooldown }).continue, true);
  assert.equal(noticeLines.length, 2);
  assert.equal(detached.length, 1);
  assert.deepEqual(detached[0][1].slice(-3), ["update", "check", "--quiet"]);
  assert.equal(detached[0][2].detached, true);
  assert.equal(detached[0][2].cwd, homedir());
  {
    const calls = [];
    const started = [];
    const spawnFn = (command, args, options) => {
      const child = new EventEmitter();
      child.unref = () => {};
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      calls.push({ command, args, options, child });
      return child;
    };
    spawnDetachedUpdate(["__run-remote-install"], {
      stateDir: startupDir, currentPlatform: "linux", installMethod: "npm",
      env: { INVOCATION_ID: "systemd" }, spawnFn,
    });
    assert.equal(calls[0].command, "systemd-run");
    assert.deepEqual(calls[0].args.slice(0, 3), ["--user", "--scope", "--quiet"]);
    calls[0].child.emit("error", Object.assign(new Error("missing"), { code: "ENOENT" }));
    assert.equal(calls[1].command, process.execPath);
    assert.equal(calls[1].options.cwd, homedir());
    assert.equal(calls[1].options.env.ORIGINROUTER_NON_INTERACTIVE_SERVICE, "1");
    assert.equal(spawnDetachedUpdate(["__run-remote-rollback", "--operation-id", "rollback-1"], {
      stateDir: "C:\\Users\\O'Brien\\update state", currentPlatform: "win32", installMethod: "npm",
      spawnFn, onStarted: (pid) => started.push(pid),
    }), null);
    assert.equal(calls[2].command, "powershell.exe");
    assert.deepEqual(calls[2].args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    const script = Buffer.from(calls[2].args.at(-1), "base64").toString("utf16le");
    assert.match(script, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
    assert.match(script, /--originrouter-service-home "C:\\Users\\O''Brien\\update state"/);
    assert.match(script, /--originrouter-non-interactive-service/);
    calls[2].child.stdout.emit("data", "4201\n");
    calls[2].child.emit("close", 0);
    assert.deepEqual(started, [4201]);
  }

  {
    const loader = join(root, "cloud-seeding-loader.mjs");
    const preloader = join(root, "cloud-seeding-preload.mjs");
    const calls = join(root, "cloud-seeding-called");
    writeFileSync(loader, [
      "export async function load(url, context, nextLoad) {",
      "  const result = await nextLoad(url, context);",
      "  if (!url.endsWith('/src/commands/agentRouteSetup.js')) return result;",
      "  const probe = \"import { writeFileSync } from 'node:fs';\" +",
      "    \"export async function initializeDefaultCloudRoutes() { writeFileSync(process.env.ORIGINROUTER_TEST_CLOUD_PROBE, 'called'); } \";",
      "  const source = String(result.source).replace('export async function initializeDefaultCloudRoutes(', 'async function originalInitializeDefaultCloudRoutes(');",
      "  return { ...result, source: source + '\\n' + probe };",
      "}",
    ].join("\n"));
    writeFileSync(preloader, [
      "import { register } from 'node:module';",
      "register(" + JSON.stringify(pathToFileURL(loader).href) + ");",
      "globalThis.fetch = async () => new Response(JSON.stringify({ version: '99.9.9' }));",
    ].join("\n"));
    const entry = fileURLToPath(new URL("../bin/originrouter.js", import.meta.url));
    for (const command of ["update", "upgrade"]) {
      const output = execFileSync(process.execPath, [
        "--import", pathToFileURL(preloader).href, entry, command, "check", "--quiet",
      ], { env: { ...process.env, ORIGINROUTER_HOME: join(root, "quiet-check"), ORIGINROUTER_TEST_CLOUD_PROBE: calls } });
      assert.equal(String(output), "");
    }
    assert.equal(existsSync(calls), false);
    assert.equal(readUpdateState(join(root, "quiet-check")).latest_version, "99.9.9");
  }

  assert.equal(handleStartupUpdate({
    ...startupOptions, config: { updates: { mode: "auto" } }, now: afterCooldown,
  }).continue, true);
  assert.equal(noticeLines.length, 2);

  assert.equal(isUnattendedSessionLaunch({
    argv: ["node", "originrouter.js", "claude-sdk"],
    env: { ORIGINROUTER_MANAGED_AGENT: "1" },
  }), true);
  assert.equal(isUnattendedSessionLaunch({
    argv: ["node", "originrouter.js", "codex-app-server", "--originrouter-session", "abc"],
    env: {},
  }), true);
  assert.equal(isUnattendedSessionLaunch({
    argv: ["node", "originrouter.js", "claude"],
    env: {},
  }), false);

  const unattendedDir = join(root, "unattended-startup");
  writeUpdateState(unattendedDir, {
    latest_version: "9.9.9",
    latest_channel: "stable",
    last_checked_at: checkedAt.toISOString(),
  });
  const oldManagedEnv = process.env.ORIGINROUTER_MANAGED_AGENT;
  process.env.ORIGINROUTER_MANAGED_AGENT = "1";
  let unattendedPrompted = false;
  let unattendedInstalled = false;
  let unattended;
  try {
    unattended = await handleStartupUpdate({
      stateDir: unattendedDir,
      config: { updates: { mode: "auto" } },
      installContext: npmContext,
      env: { ...process.env, CI: "true" },
      promptFn: async () => { unattendedPrompted = true; return "update"; },
      installFn: async () => { unattendedInstalled = true; return { updated: true }; },
    });
  } finally {
    if (oldManagedEnv === undefined) delete process.env.ORIGINROUTER_MANAGED_AGENT;
    else process.env.ORIGINROUTER_MANAGED_AGENT = oldManagedEnv;
  }
  assert.equal(unattended.continue, true);
  assert.equal(unattended.unattended, true);
  assert.equal(unattendedPrompted, false);
  assert.equal(unattendedInstalled, false);

  const installDir = join(root, "install");
  writeUpdateState(installDir, {
    latest_version: "9.9.9",
    latest_channel: "stable",
    last_checked_at: checkedAt.toISOString(),
  });
  const oldHome = process.env.ORIGINROUTER_HOME;
  process.env.ORIGINROUTER_HOME = installDir;
  const daemonState = join(installDir, "daemon.state.json");
  writeFileSync(daemonState, JSON.stringify({ pid: 99999999, localApiPort: 7437 }));
  let spawned;
  const result = await installLatestVersion({
    stateDir: installDir,
    config: { updates: { mode: "prompt" } },
    installContext: { ...npmContext, writable: true },
    forceCheck: false,
    serviceInstalledFn: () => false,
    readInstalledVersionFn: () => "9.9.9",
    spawnFn: (command, args) => {
      spawned = { command, args };
      const child = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    },
  });
  assert.equal(result.updated, true);
  assert.equal(spawned.command, "npm");
  assert.deepEqual(spawned.args, ["install", "--global", "@originrouter/cli@9.9.9"]);
  assert.equal(result.restart_required, true);
  assert.equal(result.status.restart_required, true);
  assert.equal(result.status.update_available, false);
  assert.equal(readUpdateState(installDir).last_result, "updated");
  assert.equal(JSON.parse(readFileSync(daemonState, "utf8")).localApiPort, 7437);

  writeApiToken(installDir, "a".repeat(64));
  writeFileSync(daemonState, JSON.stringify({ pid: process.pid, localApiPort: 7437 }));
  const responseFor = (payload) => ({ ok: true, json: async () => payload });
  const active = await inspectUpdateActivity({
    stateDir: installDir,
    fetchFn: async (url) => {
      if (url.includes("/agent/local/sessions")) return responseFor({ sessions: [] });
      if (url.includes("/sessions")) return responseFor({ sessions: [] });
      return responseFor({ runs: [{ state: "executing" }] });
    },
  });
  assert.deepEqual(active, {
    daemon_running: true,
    active: true,
    reason: "active_collaboration",
  });
  const idle = await inspectUpdateActivity({
    stateDir: installDir,
    fetchFn: async (url) => {
      if (url.includes("/agent/local/sessions")) {
        return responseFor({ sessions: [{ status: "stopped" }] });
      }
      if (url.includes("/sessions")) return responseFor({ sessions: [{ status: "exited" }] });
      return responseFor({ runs: [{ state: "paused" }] });
    },
  });
  assert.deepEqual(idle, { daemon_running: true, active: false, reason: null });
  const unknown = await inspectUpdateActivity({
    stateDir: installDir,
    timeoutMs: 5,
    fetchFn: async (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(
        Object.assign(new Error("aborted"), { name: "AbortError" }),
      ), { once: true });
    }),
  });
  assert.deepEqual(unknown, {
    daemon_running: true,
    active: true,
    reason: "daemon_activity_unknown",
  });

  // A state file truncated by a crash mid-write used to escape readJson as a
  // raw JSON.parse error and kill `originrouter update` outright. Regenerable
  // state must read as absent instead, and the corrupt file is kept under a
  // quarantined name rather than silently discarded.
  const corruptDir = join(root, "corrupt-daemon-state");
  mkdirSync(corruptDir, { recursive: true });
  writeFileSync(join(corruptDir, "daemon.state.json"), "{\"pid\": 1234, '");
  const corruptActivity = await inspectUpdateActivity({ stateDir: corruptDir });
  assert.deepEqual(corruptActivity, {
    daemon_running: false,
    active: false,
    reason: null,
  });
  const corruptLeftovers = readdirSync(corruptDir)
    .filter((entry) => entry.startsWith("daemon.state.json.corrupt-"));
  assert.equal(corruptLeftovers.length, 1, "the unreadable state is preserved, not lost");

  for (const running of [false, true]) {
    const refreshDir = join(root, `refresh-${running}`);
    writeUpdateState(refreshDir, { latest_version: "9.9.9", latest_channel: "stable" });
    if (running) {
      writeApiToken(refreshDir, "b".repeat(64));
      writeFileSync(join(refreshDir, "daemon.state.json"), JSON.stringify({ pid: process.pid, localApiPort: 7437 }));
    }
    let refreshed;
    const order = [];
    const updated = await installLatestVersion({
      stateDir: refreshDir,
      installContext: { ...npmContext, writable: true },
      forceCheck: false,
      fetchFn: async () => responseFor({ sessions: [], runs: [] }),
      serviceInstalledFn: () => true,
      currentPlatform: "win32",
      stopServiceFn: async (options) => { assert.equal(options.stateDir, refreshDir); order.push("stop"); },
      readInstalledVersionFn: () => "9.9.9",
      refreshServiceFn: async (options) => { refreshed = options; order.push("refresh"); },
      spawnFn: () => {
        order.push("install");
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });
    assert.equal(refreshed.start, running);
    assert.equal(refreshed.stateDir, refreshDir);
    assert.equal(updated.service_refreshed, true);
    assert.equal(updated.service_restarted, running);
    assert.deepEqual(order, ["stop", "install", "refresh"]);
  }

  const stopFailureDir = join(root, "stop-failure");
  writeUpdateState(stopFailureDir, { latest_version: "9.9.9", latest_channel: "stable" });
  await assert.rejects(installLatestVersion({
    stateDir: stopFailureDir,
    installContext: { ...npmContext, writable: true },
    forceCheck: false,
    serviceInstalledFn: () => true,
    currentPlatform: "win32",
    stopServiceFn: async () => { throw new Error("termination denied"); },
    spawnFn: () => { assert.fail("npm must not replace files while the old service cannot be stopped"); },
  }), /Cannot stop the previous background service.*termination denied/);
  assert.equal(readUpdateState(stopFailureDir).last_failure_kind, "service_stop_failed");

  const refreshFailureDir = join(root, "refresh-failure");
  writeUpdateState(refreshFailureDir, { latest_version: "9.9.9", latest_channel: "stable" });
  const refreshFailure = await installLatestVersion({
    stateDir: refreshFailureDir,
    installContext: { ...npmContext, writable: true },
    forceCheck: false,
    serviceInstalledFn: () => true,
    readInstalledVersionFn: () => "9.9.9",
    refreshServiceFn: async () => { throw new Error("registration denied"); },
    spawnFn: () => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    },
  });
  assert.equal(refreshFailure.updated, true, "the package update already completed");
  assert.equal(refreshFailure.service_refreshed, false);
  assert.match(refreshFailure.service_restart_error, /registration denied/);
  assert.equal(readUpdateState(refreshFailureDir).last_result, "service_refresh_failed");
  assert.equal(readUpdateState(refreshFailureDir).last_failure_kind, "service_refresh_failed");

  // Execute a real fresh CLI process, checking the lexical package location
  // and inherited state directory rather than importing the old service code.
  mkdirSync(join(npmRoot, "bin"), { recursive: true });
  const refreshRecord = join(root, "fresh-cli.json");
  writeFileSync(join(npmRoot, "bin", "originrouter.js"), `require('node:fs').writeFileSync(${JSON.stringify(refreshRecord)}, JSON.stringify({ args: process.argv.slice(2), home: process.env.ORIGINROUTER_HOME }));`);
  await refreshInstalledService({ installContext: npmContext, stateDir: refreshFailureDir, start: true });
  assert.deepEqual(JSON.parse(readFileSync(refreshRecord, "utf8")), {
    args: ["service", "refresh", "--start"], home: refreshFailureDir,
  });
  await stopInstalledService({ installContext: npmContext, stateDir: refreshFailureDir });
  assert.deepEqual(JSON.parse(readFileSync(refreshRecord, "utf8")), {
    args: ["service", "stop"], home: refreshFailureDir,
  });

  if (oldHome === undefined) delete process.env.ORIGINROUTER_HOME;
  else process.env.ORIGINROUTER_HOME = oldHome;

  const status = cachedUpdateStatus({
    stateDir: failureDir,
    config: { updates: { mode: "auto" } },
    currentVersion: "0.2.1",
    installContext: npmContext,
  });
  assert.equal(status.mode, "auto");
  assert.equal(status.update_available, true);

  const mismatchDir = join(root, "mismatch");
  writeUpdateState(mismatchDir, {
    latest_version: "9.9.9",
    latest_channel: "stable",
    last_checked_at: checkedAt.toISOString(),
  });
  await assert.rejects(
    () => installLatestVersion({
      stateDir: mismatchDir,
      installContext: { ...npmContext, writable: true },
      forceCheck: false,
      serviceInstalledFn: () => false,
      readInstalledVersionFn: () => "0.2.1",
      spawnFn: () => {
        const child = new EventEmitter();
        child.kill = () => true;
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    }),
    (error) => error.code === "UPDATE_POST_INSTALL_VERSION_MISMATCH",
  );
  assert.equal(readUpdateState(mismatchDir).last_failure_kind, "post_install_version_mismatch");

  const permissionDir = join(root, "permission");
  writeUpdateState(permissionDir, {
    latest_version: "9.9.9",
    latest_channel: "stable",
    last_checked_at: checkedAt.toISOString(),
  });
  await assert.rejects(
    () => installLatestVersion({
      stateDir: permissionDir,
      installContext: { ...npmContext, writable: false },
      forceCheck: false,
    }),
    (error) => error.code === "EACCES" && /will not invoke sudo/.test(error.message),
  );
  assert.equal(readUpdateState(permissionDir).last_failure_kind, "no_permissions");

  const timeoutSignals = [];
  await assert.rejects(
    () => runInstaller("npm", ["install"], {
      timeoutMs: 5,
      killGraceMs: 5,
      forceKillWaitMs: 20,
      spawnFn: () => {
        const child = new EventEmitter();
        child.kill = (signal) => {
          timeoutSignals.push(signal);
          if (signal === "SIGKILL") queueMicrotask(() => child.emit("exit", null, signal));
          return true;
        };
        return child;
      },
    }),
    (error) => error.code === "UPDATE_TIMEOUT" && error.termination_confirmed === true,
  );
  assert.deepEqual(timeoutSignals, ["SIGTERM", "SIGKILL"]);

  // npm itself prints nothing during a global install, so the command reads
  // as hung for minutes on a slow network. runInstaller draws its own status:
  // a heartbeat line on a non-TTY stderr, a spinner line it erases on a TTY.
  const heartbeatWrites = [];
  const heartbeatStream = { isTTY: false, write: (chunk) => heartbeatWrites.push(chunk) };
  await runInstaller("npm", ["install"], {
    progressLabel: "Installing test package with npm",
    progressStream: heartbeatStream,
    progressHeartbeatMs: 5,
    spawnFn: () => {
      const child = new EventEmitter();
      setTimeout(() => child.emit("exit", 0, null), 20);
      return child;
    },
  });
  assert.ok(
    heartbeatWrites.some((chunk) => /Installing test package with npm.*elapsed/.test(chunk)),
    `a non-TTY run must announce it is still alive; got ${JSON.stringify(heartbeatWrites)}`,
  );

  const ttyWrites = [];
  const ttyStream = { isTTY: true, write: (chunk) => ttyWrites.push(chunk) };
  await runInstaller("npm", ["install"], {
    progressLabel: "Installing test package with npm",
    progressStream: ttyStream,
    progressTickMs: 2,
    spawnFn: () => {
      const child = new EventEmitter();
      setTimeout(() => child.emit("exit", 0, null), 20);
      return child;
    },
  });
  assert.ok(
    ttyWrites.some((chunk) => /Installing test package with npm/.test(chunk)),
    "the spinner must actually paint while the installer runs",
  );
  assert.equal(
    ttyWrites[ttyWrites.length - 1],
    "\r\x1b[K",
    "the spinner line is erased when the installer exits — no residue",
  );

  // Two-phase Ctrl+C protection during package-manager global install:
  // 1st SIGINT on TTY warns and waits for safe completion instead of killing
  // npm mid-reify; 2nd SIGINT cleanly kills the installer process group.
  {
    const signals = new EventEmitter();
    const writes = [];
    const tty = { isTTY: true, write: (chunk) => writes.push(chunk) };
    let killed = false;
    let activeChild;
    const installPromise = runInstaller("npm", ["install", "--global", "@originrouter/cli@9.9.9"], {
      progressLabel: "Installing @originrouter/cli@9.9.9 with npm",
      progressStream: tty,
      progressTickMs: 50,
      signalTarget: signals,
      interruptMode: "defer-then-force",
      recoveryCommand: "npm install --global @originrouter/cli@9.9.9",
      spawnFn: () => {
        activeChild = new EventEmitter();
        activeChild.kill = () => { killed = true; return true; };
        return activeChild;
      },
    });
    signals.emit("SIGINT");
    assert.equal(killed, false, "first interactive SIGINT must not kill npm mid-reify");
    assert.ok(
      writes.some((chunk) => /Press Ctrl\+C again to force cancel/.test(chunk)),
      "first interactive SIGINT must warn user and explain second Ctrl+C escape hatch",
    );
    activeChild.emit("exit", 0, null);
    const outcome = await installPromise;
    assert.equal(outcome.code, 0);
    assert.equal(outcome.interrupt_deferred, true);
    assert.equal(signals.listenerCount("SIGINT"), 0);
    assert.equal(signals.listenerCount("SIGTERM"), 0);
  }

  {
    const signals = new EventEmitter();
    const tty = { isTTY: true, write: () => {} };
    const receivedSignals = [];
    let activeChild;
    const installPromise = runInstaller("npm", ["install", "--global", "@originrouter/cli@9.9.9"], {
      progressLabel: "Installing @originrouter/cli@9.9.9 with npm",
      progressStream: tty,
      killGraceMs: 10,
      forceKillWaitMs: 20,
      signalTarget: signals,
      interruptMode: "defer-then-force",
      recoveryCommand: "npm install --global @originrouter/cli@9.9.9",
      spawnFn: () => {
        activeChild = new EventEmitter();
        activeChild.kill = (sig) => {
          receivedSignals.push(sig);
          if (sig === "SIGTERM") queueMicrotask(() => activeChild.emit("exit", null, sig));
          return true;
        };
        return activeChild;
      },
    });
    signals.emit("SIGINT");
    assert.deepEqual(receivedSignals, []);
    signals.emit("SIGINT");
    await assert.rejects(
      installPromise,
      (error) => error.code === "UPDATE_INTERRUPTED"
        && error.signal === "SIGINT"
        && error.exitCode === 130
        && error.termination_confirmed === true
        && error.keep_update_lock === false
        && /npm install --global @originrouter\/cli@9\.9\.9/.test(error.message),
    );
    assert.deepEqual(receivedSignals, ["SIGTERM"]);
    assert.equal(signals.listenerCount("SIGINT"), 0);
  }

  // Non-TTY SIGINT and SIGTERM cancel immediately without waiting for a second Ctrl+C.
  {
    const signals = new EventEmitter();
    const nonTty = { isTTY: false, write: () => {} };
    const installPromise = runInstaller("npm", ["install"], {
      progressStream: nonTty,
      killGraceMs: 10,
      forceKillWaitMs: 20,
      signalTarget: signals,
      interruptMode: "defer-then-force",
      spawnFn: () => {
        const child = new EventEmitter();
        child.kill = (sig) => {
          queueMicrotask(() => child.emit("exit", null, sig));
          return true;
        };
        return child;
      },
    });
    signals.emit("SIGTERM");
    await assert.rejects(
      installPromise,
      (error) => error.code === "UPDATE_INTERRUPTED" && error.signal === "SIGTERM" && error.exitCode === 143,
    );
    assert.equal(signals.listenerCount("SIGTERM"), 0);
  }

  // Forced interrupt inside installLatestVersion marks state as interrupted and
  // releases the lock once termination is confirmed.
  {
    const interruptDir = join(root, "interrupted-install");
    writeUpdateState(interruptDir, {
      latest_version: "9.9.9",
      latest_channel: "stable",
      last_checked_at: checkedAt.toISOString(),
    });
    const signals = new EventEmitter();
    const nonTty = { isTTY: false, write: () => {} };
    const promise = installLatestVersion({
      stateDir: interruptDir,
      installContext: { ...npmContext, writable: true },
      forceCheck: false,
      serviceInstalledFn: () => false,
      signalTarget: signals,
      progressStream: nonTty,
      installerKillGraceMs: 10,
      installerForceKillWaitMs: 20,
      spawnFn: () => {
        const child = new EventEmitter();
        child.kill = (sig) => {
          queueMicrotask(() => child.emit("exit", null, sig));
          return true;
        };
        return child;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    signals.emit("SIGINT");
    await assert.rejects(promise, (error) => error.code === "UPDATE_INTERRUPTED");
    assert.equal(readUpdateState(interruptDir).last_result, "interrupted");
    assert.equal(readUpdateState(interruptDir).last_failure_kind, "interrupted");
    assert.equal(isUpdateLockActive(interruptDir), false);
  }

  // Lock contention must never clobber the active update's `installing` state,
  // and waitForLock: true must idempotently wait for the active update to finish.
  {
    const lockedDir = join(root, "locked-contention");
    writeUpdateState(lockedDir, {
      latest_version: "9.9.9",
      latest_channel: "stable",
      last_result: "installing",
      target_version: "9.9.9",
    });
    const heldLock = acquireUpdateLock(lockedDir, { targetVersion: "9.9.9", phase: "installing" });
    try {
      assert.equal(readUpdateLock(lockedDir)?.target_version, "9.9.9");
      assert.equal(cachedUpdateStatus({ stateDir: lockedDir, installContext: npmContext }).update_in_progress, true);
      const nonBlocking = await installLatestVersion({
        stateDir: lockedDir,
        installContext: { ...npmContext, writable: true },
        forceCheck: false,
        waitForLock: false,
      });
      assert.equal(nonBlocking.updated, false);
      assert.equal(nonBlocking.reason, "update_in_progress");
      assert.equal(nonBlocking.active_update?.target_version, "9.9.9");
      assert.equal(
        readUpdateState(lockedDir).last_result,
        "installing",
        "lock contention must not overwrite the active updater's installing state",
      );

      let diskVersion = VERSION;
      setTimeout(() => {
        diskVersion = "9.9.9";
        writeUpdateState(lockedDir, { last_result: "updated", installed_version: "9.9.9" });
        heldLock.release();
      }, 25);
      const waited = await installLatestVersion({
        stateDir: lockedDir,
        installContext: { ...npmContext, writable: true },
        forceCheck: false,
        waitForLock: true,
        lockPollIntervalMs: 5,
        lockWaitTimeoutMs: 2_000,
        progressStream: { isTTY: false, write: () => {} },
        readInstalledVersionFn: () => diskVersion,
      });
      assert.equal(waited.updated, false);
      assert.equal(waited.reason, "already_current");
      assert.equal(waited.waited_for_active_update, true);
      assert.equal(waited.installed_version, "9.9.9");
    } finally {
      heldLock.release();
    }
  }

  // Interrupting a waiter does not disturb the active updater's lock.
  {
    const waitInterruptDir = join(root, "wait-interrupt");
    writeUpdateState(waitInterruptDir, { latest_version: "9.9.9", latest_channel: "stable", last_result: "installing" });
    const activeLock = acquireUpdateLock(waitInterruptDir, { targetVersion: "9.9.9" });
    const signals = new EventEmitter();
    try {
      const waitPromise = installLatestVersion({
        stateDir: waitInterruptDir,
        installContext: { ...npmContext, writable: true },
        forceCheck: false,
        waitForLock: true,
        lockPollIntervalMs: 10,
        progressStream: { isTTY: false, write: () => {} },
        signalTarget: signals,
      });
      setTimeout(() => signals.emit("SIGINT"), 15);
      await assert.rejects(waitPromise, (error) => error.code === "UPDATE_INTERRUPTED");
      assert.equal(isUpdateLockActive(waitInterruptDir), true, "active updater lock must remain untouched");
      assert.equal(signals.listenerCount("SIGINT"), 0);
    } finally {
      activeLock.release();
    }
  }

  // Freshly-created empty lock file (between open("wx") and writeSync) must not
  // be prematurely unlinked as corrupt; dead-PID stale lock IS safely reclaimed.
  {
    const reclaimDir = join(root, "reclaim-lock");
    mkdirSync(reclaimDir, { recursive: true });
    writeFileSync(updateLockPath(reclaimDir), "");
    assert.throws(
      () => acquireUpdateLock(reclaimDir),
      (error) => error.code === "UPDATE_LOCKED",
      "brand-new empty lock file inside init grace window must not be stolen",
    );
    writeFileSync(
      updateLockPath(reclaimDir),
      JSON.stringify({ pid: 99999999, token: "dead-token", created_at: "2020-01-01T00:00:00.000Z" }),
    );
    const reclaimed = acquireUpdateLock(reclaimDir, { targetVersion: "9.9.9" });
    assert.equal(readUpdateLock(reclaimDir)?.pid, process.pid);
    reclaimed.release();
  }

  // Reconciling stuck `installing` state when a crashed/interrupted previous
  // run actually landed the new version on disk.
  {
    const reconcileDir = join(root, "reconcile-stuck");
    writeUpdateState(reconcileDir, {
      latest_version: VERSION,
      latest_channel: "stable",
      last_result: "installing",
      target_version: VERSION,
    });
    const statusBefore = cachedUpdateStatus({ stateDir: reconcileDir, installContext: npmContext });
    assert.equal(statusBefore.update_in_progress, false);
    assert.equal(statusBefore.last_result, "interrupted");

    let refreshedOnReconcile = false;
    const reconciled = await installLatestVersion({
      stateDir: reconcileDir,
      installContext: { ...npmContext, writable: true },
      forceCheck: false,
      serviceInstalledFn: () => true,
      refreshServiceFn: async () => { refreshedOnReconcile = true; },
    });
    assert.equal(reconciled.reason, "already_current");
    assert.equal(reconciled.reconciled, true);
    assert.equal(refreshedOnReconcile, true);
    assert.equal(readUpdateState(reconcileDir).last_result, "updated");
  }

  // Windows daemon stopped before install must be restarted on install failure.
  {
    const winRecoveryDir = join(root, "win-recovery");
    writeUpdateState(winRecoveryDir, { latest_version: "9.9.9", latest_channel: "stable" });
    writeApiToken(winRecoveryDir, "c".repeat(64));
    writeFileSync(
      join(winRecoveryDir, "daemon.state.json"),
      JSON.stringify({ pid: process.pid, localApiPort: 7437 }),
    );
    const events = [];
    await assert.rejects(
      installLatestVersion({
        stateDir: winRecoveryDir,
        installContext: { ...npmContext, writable: true },
        forceCheck: false,
        fetchFn: async () => responseFor({ sessions: [], runs: [] }),
        serviceInstalledFn: () => true,
        currentPlatform: "win32",
        stopServiceFn: async () => { events.push("stop"); },
        startServiceFn: async () => { events.push("start"); },
        spawnFn: () => {
          events.push("install");
          const child = new EventEmitter();
          queueMicrotask(() => child.emit("exit", 1, null));
          return child;
        },
      }),
      (error) => error.code === "UPDATE_INSTALL_FAILED",
    );
    assert.deepEqual(events, ["stop", "install", "start"]);
  }

  // Registry URL resolution respects env vars and .npmrc (scoped > global > default).
  {
    const npmrcDir = join(root, "npmrc");
    mkdirSync(npmrcDir, { recursive: true });
    const npmrcFile = join(npmrcDir, ".npmrc");
    writeFileSync(npmrcFile, [
      "# comment",
      "registry=https://registry.npmmirror.com/",
      "@originrouter:registry = https://npm.internal.example/custom/",
    ].join("\n"));
    assert.equal(
      resolveNpmLatestUrl({ env: {}, homeDir: npmrcDir }),
      "https://npm.internal.example/custom/@originrouter%2fcli/latest",
    );
    assert.equal(
      resolveNpmLatestUrl({ env: { npm_config_registry: "https://mirror.example.org/" }, homeDir: npmrcDir }),
      "https://mirror.example.org/@originrouter%2fcli/latest",
    );
    assert.equal(
      resolveNpmLatestUrl({
        env: {
          npm_config_registry: "https://mirror.example.org/",
          "npm_config_@originrouter:registry": "https://scoped.example.org",
        },
        homeDir: npmrcDir,
      }),
      "https://scoped.example.org/@originrouter%2fcli/latest",
    );
    assert.equal(
      resolveNpmLatestUrl({ env: {}, homeDir: join(root, "missing-home") }),
      "https://registry.npmjs.org/@originrouter%2fcli/latest",
    );
  }

  // POSIX global prefix detection stages separately and checks bin writability.
  {
    const prefixRoot = join(root, "posix-prefix");
    const posixPkg = join(prefixRoot, "lib", "node_modules", "@originrouter", "cli");
    const posixBin = join(prefixRoot, "bin");
    mkdirSync(posixPkg, { recursive: true });
    mkdirSync(posixBin, { recursive: true });
    const posixCtx = detectInstallContext({
      packageRoot: posixPkg,
      entryPath: join(posixBin, "or"),
      platformName: "darwin",
    });
    assert.equal(posixCtx.method, "npm");
    assert.equal(posixCtx.npm_prefix, prefixRoot);
    assert.equal(posixCtx.bin_dir, posixBin);
    assert.equal(posixCtx.writable, true);

    let spawnedEnv;
    let stagedPrefix;
    const prefixInstallDir = join(root, "prefix-pin");
    writeUpdateState(prefixInstallDir, { latest_version: "9.9.9", latest_channel: "stable" });
    await installLatestVersion({
      stateDir: prefixInstallDir,
      installContext: posixCtx,
      forceCheck: false,
      serviceInstalledFn: () => false,
      currentPlatform: "darwin",
      spawnFn: (_cmd, args, options) => {
        spawnedEnv = options.env;
        assert.ok(args.includes("--global"));
        stagedPrefix = args[args.indexOf("--prefix") + 1];
        const stagedCli = join(stagedPrefix, "lib", "node_modules", "@originrouter", "cli");
        mkdirSync(join(stagedCli, "bin"), { recursive: true });
        writeFileSync(join(stagedCli, "package.json"), '{"version":"9.9.9"}');
        writeFileSync(join(stagedCli, "bin", "originrouter.js"), 'console.log("9.9.9");\n');
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });
    assert.equal(spawnedEnv.npm_config_prefix, undefined);
    assert.match(stagedPrefix, /[\\/]@originrouter[\\/]\.or-s-[a-f0-9]{6}$/);
    assert.equal(readInstalledVersion(posixCtx), "9.9.9");
    assert.equal(readlinkSync(join(posixBin, "originrouter")),
      join("..", "lib", "node_modules", "@originrouter", "cli", "bin", "originrouter.js"));

    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      chmodSync(posixBin, 0o555);
      try {
        const readOnlyBinCtx = detectInstallContext({
          packageRoot: posixPkg,
          entryPath: join(posixBin, "or"),
          platformName: "darwin",
        });
        assert.equal(readOnlyBinCtx.writable, false, "non-writable bin dir must mark install non-writable");
      } finally {
        chmodSync(posixBin, 0o755);
      }
    }
  }

  // Startup update (auto mode) refreshes completion and does not fire a racing
  // background checkForUpdate when installing.
  // =========================================================================
  // P1: Managed Immutable Versioned Slots (atomic switch, rollback, GC, shims)
  // =========================================================================
  {
    const writeFakeStagedPackage = (stagingDir, version, { broken = false } = {}) => {
      const pkgRoot = join(stagingDir, "node_modules", "@originrouter", "cli");
      mkdirSync(join(pkgRoot, "bin"), { recursive: true });
      writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({
        name: "@originrouter/cli",
        version,
        type: "module",
      }));
      writeFileSync(
        join(pkgRoot, "bin", "originrouter.js"),
        broken
          ? "process.stderr.write('boom\\n'); process.exit(2);\n"
          : `if (process.argv.includes('--version')) console.log(${JSON.stringify(version)}); else console.log('run:' + ${JSON.stringify(version)} + ':' + process.argv.slice(2).join(','));\n`,
      );
      writeFileSync(
        join(pkgRoot, "bin", "originrouter-windows-service.js"),
        `// windows service launcher for ${version}\n`,
      );
      return pkgRoot;
    };

    const managedRoot = join(root, "managed-home");
    const layout = managedLayout(managedRoot);

    // 1. Initial install via commitManagedSlot.js CLI helper (same path as install.sh/install.ps1).
    const initialStaging = createStagingDir(managedRoot, "1.0.0");
    writeFakeStagedPackage(initialStaging, "1.0.0");
    const commitCliPath = fileURLToPath(new URL("../src/update/commitManagedSlot.js", import.meta.url));
    const committedOut = execFileSync(
      process.execPath,
      [commitCliPath, "--managed-root", managedRoot, "--staging-dir", initialStaging, "--expected-version", "1.0.0"],
      { encoding: "utf8" },
    ).trim();
    assert.equal(committedOut, "1.0.0");
    assert.equal(readActiveManagedVersion(managedRoot), "1.0.0");
    assert.equal(existsSync(initialStaging), false, "staging dir must be atomically promoted, not left behind");

    // Verify REAL launcher.cjs executes slot 1.0.0 end-to-end!
    const launcherBin = process.platform === "win32" ? layout.launcherPath : layout.originrouterBinPath;
    assert.equal(
      execFileSync(process.execPath, [launcherBin, "--version"], { encoding: "utf8" }).trim(),
      "1.0.0",
    );
    if (process.platform !== "win32") {
      assert.equal(lstatSync(layout.currentLinkPath).isSymbolicLink(), true);
      assert.equal(lstatSync(layout.orBinPath).isSymbolicLink(), true);
    }

    // 2. detectInstallContext identifies method === "managed" and readInstalledVersion reads active slot.
    const managedCtx = detectInstallContext({
      packageRoot: layout.slotPackageRoot("1.0.0"),
      entryPath: launcherBin,
    });
    assert.equal(managedCtx.method, "managed");
    assert.equal(managedCtx.managed_root, managedRoot);
    assert.equal(managedCtx.writable, true);
    assert.equal(readInstalledVersion(managedCtx), "1.0.0");

    // 3. Interrupted staging (Ctrl+C) cancels IMMEDIATELY, deletes staging dir, and leaves 1.0.0 untouched!
    const managedStateDir = join(root, "managed-state");
    writeUpdateState(managedStateDir, { latest_version: "9.8.0", latest_channel: "stable" });
    const interruptSignals = new EventEmitter();
    let capturedStagingDir = null;
    const abortedPromise = installLatestVersion({
      stateDir: managedStateDir,
      installContext: managedCtx,
      forceCheck: false,
      serviceInstalledFn: () => false,
      signalTarget: interruptSignals,
      progressStream: { isTTY: true, write: () => {} },
      installerKillGraceMs: 10,
      installerForceKillWaitMs: 20,
      spawnFn: (_cmd, args) => {
        const prefixIdx = args.indexOf("--prefix");
        assert.ok(prefixIdx >= 0, "managed staging must pass --prefix <stagingDir>");
        capturedStagingDir = args[prefixIdx + 1];
        const child = new EventEmitter();
        child.kill = (sig) => {
          queueMicrotask(() => child.emit("exit", null, sig));
          return true;
        };
        return child;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Notice: single SIGINT on TTY immediately cancels managed staging because live version is untouched!
    interruptSignals.emit("SIGINT");
    await assert.rejects(abortedPromise, (error) => error.code === "UPDATE_INTERRUPTED");
    assert.equal(existsSync(capturedStagingDir), false, "aborted staging dir must be removed");
    assert.equal(readActiveManagedVersion(managedRoot), "1.0.0", "live version must stay 1.0.0");
    assert.equal(
      execFileSync(process.execPath, [launcherBin, "--version"], { encoding: "utf8" }).trim(),
      "1.0.0",
    );

    // 4. Failed pre-commit smoke test rejects BEFORE touching current or active-version.json!
    writeUpdateState(managedStateDir, { latest_version: "9.8.0", latest_channel: "stable" });
    await assert.rejects(
      installLatestVersion({
        stateDir: managedStateDir,
        installContext: managedCtx,
        forceCheck: false,
        serviceInstalledFn: () => false,
        spawnFn: (_cmd, args) => {
          const prefixDir = args[args.indexOf("--prefix") + 1];
          writeFakeStagedPackage(prefixDir, "9.8.0", { broken: true });
          const child = new EventEmitter();
          queueMicrotask(() => child.emit("exit", 0, null));
          return child;
        },
      }),
      (error) => error.code === "UPDATE_POST_INSTALL_VERSION_MISMATCH" && /pre-commit verification/.test(error.message),
    );
    assert.equal(readActiveManagedVersion(managedRoot), "1.0.0", "broken staged build must never replace active slot");
    assert.equal(existsSync(layout.slotDir("9.8.0")), false, "broken staged build must not be promoted");

    const backgroundDir = join(root, "background-update");
    const autoConfig = { updates: { mode: "auto" } };
    writeUpdateState(backgroundDir, { latest_version: "9.8.0", latest_channel: "stable" });
    writeFileSync(join(backgroundDir, "daemon.state.json"), JSON.stringify({
      pid: process.pid, localApiPort: 1, localApiBindAddress: "127.0.0.1",
    }));
    writeApiToken(backgroundDir, "a".repeat(64));
    const beforeStaging = readFileSync(layout.activeFilePath, "utf8");
    const background = await stageManagedUpdate({
      stateDir: backgroundDir, config: autoConfig, installContext: managedCtx, targetVersion: "9.8.0",
      spawnFn: (_cmd, args) => {
        writeFakeStagedPackage(args[args.indexOf("--prefix") + 1], "9.8.0");
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });
    assert.equal(background.staged, true);
    assert.equal(readFileSync(layout.activeFilePath, "utf8"), beforeStaging);
    assert.equal(cachedUpdateStatus({
      stateDir: backgroundDir, installContext: managedCtx, config: autoConfig,
    }).state, "ready_to_activate");

    const repairDir = join(root, "in-process-repair");
    writeUpdateState(repairDir, { latest_version: "9.8.0", latest_channel: "stable" });
    let repairInstalls = 0;
    const repaired = await performInProcessManagedRestartUpdate({
      stateDir: repairDir,
      installContext: managedCtx,
      currentVersion: "1.0.0",
      repair: true,
      inspectActivityFn: async () => ({ active: false }),
      isSupervisedDaemonProcessFn: () => false,
      spawnFn: (_cmd, args) => {
        repairInstalls++;
        assert.ok(args.includes("@originrouter/cli@9.8.0"));
        writeFakeStagedPackage(args[args.indexOf("--prefix") + 1], "9.8.0");
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });
    assert.equal(repaired.updated, true);
    assert.equal(repairInstalls, 1, "explicit repair must reinstall even when the target slot is intact");
    switchManagedSlot(managedRoot, "1.0.0");

    let now = 0;
    let active = true;
    const apply = [];
    const scheduler = new DaemonUpdateScheduler({
      stateDir: backgroundDir,
      readConfigFn: () => autoConfig,
      installContextFn: () => managedCtx,
      inspectUpdateActivityFn: async () => ({ active }),
      isServiceInstalledFn: () => true,
      isServiceStoppedByUserFn: () => false,
      spawnDetachedApplyFn: (action) => apply.push(action),
      now: () => now,
      env: {},
    });
    await scheduler.checkIdle();
    active = false;
    await scheduler.checkIdle();
    now = 120_000;
    await scheduler.checkIdle();
    assert.deepEqual(apply, []);
    active = true;
    await scheduler.checkIdle();
    active = false;
    await scheduler.checkIdle();
    now += 180_000;
    await scheduler.checkIdle();
    assert.deepEqual(apply, ["__apply-staged"]);
    writeUpdateState(backgroundDir, { failed_versions: ["9.8.0"] });
    now += 180_000;
    await scheduler.checkIdle();
    assert.deepEqual(apply, ["__apply-staged"]);

    // The daemon scheduler uses the same in-process activation as remote control.
    const automaticDir = join(root, "automatic-in-process");
    writeUpdateState(automaticDir, {
      latest_version: "9.8.0", latest_channel: "stable", staged_version: "9.8.0",
    });
    let restarted = 0;
    const managedScheduler = new DaemonUpdateScheduler({
      stateDir: automaticDir,
      readConfigFn: () => autoConfig,
      installContextFn: () => managedCtx,
      inspectUpdateActivityFn: async () => ({ active: false }),
      isServiceInstalledFn: () => true,
      isServiceStoppedByUserFn: () => false,
      isSupervisedDaemonProcessFn: () => true,
      requestDaemonRestartForUpdate: () => {
        restarted++;
        assert.equal(isUpdateLockActive(automaticDir), false);
      },
      spawnDetachedApplyFn: () => assert.fail("managed scheduler must not spawn a child"),
      now: () => now,
      env: {},
    });
    await managedScheduler.checkIdle();
    now += 180_000;
    await managedScheduler.checkIdle();
    assert.equal(restarted, 1);
    assert.equal(readActiveManagedVersion(managedRoot), "9.8.0");
    assert.equal(readUpdateState(automaticDir).staged_version, null);
    switchManagedSlot(managedRoot, "1.0.0");

    // The staged slot can pass its version smoke test and still fail as a daemon.
    const failingEntry = layout.slotEntryPath("9.8.0");
    const originalEntry = readFileSync(failingEntry, "utf8");
    writeFileSync(failingEntry, `if (process.argv[2] === "daemon") process.exit(2);
${originalEntry}`);
    switchManagedSlot(managedRoot, "9.8.0", { pendingVerification: true });
    const daemonEnv = { ...process.env, ORIGINROUTER_HOME: backgroundDir };
    execFileSync(process.execPath, [launcherBin, "--version"], { env: daemonEnv });
    assert.equal(readActiveManagedState(managedRoot).pending_verification.attempts, 0);
    for (const attempts of [1, 2]) {
      assert.throws(() => execFileSync(process.execPath, [launcherBin, "daemon"], { env: daemonEnv }),
        (error) => error.status === 2);
      assert.equal(readActiveManagedState(managedRoot).pending_verification.attempts, attempts);
    }
    const recovered = execFileSync(process.execPath, [launcherBin, "daemon"], { env: daemonEnv, encoding: "utf8" });
    assert.match(recovered, /run:1\.0\.0:daemon/);
    assert.equal(readActiveManagedVersion(managedRoot), "1.0.0");
    assert.equal(readUpdateState(backgroundDir).last_result, "auto_rolled_back");
    assert.deepEqual(readUpdateState(backgroundDir).failed_versions, ["9.8.0"]);
    if (process.platform !== "win32") {
      assert.equal(readlinkSync(layout.currentLinkPath), join("versions", "1.0.0"));
    }
    // The outer launcher and its first daemon child share one attempt. Simulate
    // Windows refusing two atomic pointer renames while antivirus has it open.
    const windowsSimulator = join(root, "windows-rename-retry.cjs");
    writeFileSync(windowsSimulator, [
      "const fs = require('node:fs');",
      "Object.defineProperty(process, 'platform', { value: 'win32' });",
      "const original = fs.renameSync;",
      "let remaining = 2;",
      "fs.renameSync = (source, target) => {",
      "  if (target.endsWith('active-version.json') && remaining > 0) {",
      "    throw Object.assign(new Error('file is busy'), { code: remaining-- === 2 ? 'EPERM' : 'EBUSY' });",
      "  }",
      "  return original(source, target);",
      "};",
    ].join("\n"));
    writeFileSync(failingEntry, [
      "import { spawnSync } from 'node:child_process';",
      "if (process.argv[2] === 'daemon-supervisor') {",
      "  const child = spawnSync(process.execPath, [process.argv[1], 'daemon'], { env: process.env });",
      "  process.exitCode = child.status;",
      "} else { process.exitCode = 1; }",
    ].join("\n"));
    switchManagedSlot(managedRoot, "9.8.0", { pendingVerification: true });
    for (const attempt of [1, 2]) {
      assert.throws(() => execFileSync(process.execPath, [
        "--require", windowsSimulator, launcherBin, "daemon-supervisor", "--originrouter-service-home", backgroundDir,
      ], { env: daemonEnv }), (error) => error.status === 1);
      assert.equal(readActiveManagedState(managedRoot).pending_verification.attempts, attempt);
    }
    assert.match(execFileSync(process.execPath, [launcherBin, "daemon-supervisor"], { env: daemonEnv, encoding: "utf8" }),
      /run:1\.0\.0:daemon-supervisor/);
    assert.equal(readActiveManagedVersion(managedRoot), "1.0.0");

    writeFileSync(failingEntry, originalEntry);
    switchManagedSlot(managedRoot, "9.8.0", { pendingVerification: true });
    assert.equal(confirmActiveManagedVersionVerified(managedRoot, "1.0.0"), false);
    assert.equal(confirmActiveManagedVersionVerified(managedRoot, "9.8.0"), true);
    assert.equal(readActiveManagedState(managedRoot).pending_verification, null);
    switchManagedSlot(managedRoot, "1.0.0");
    rmSync(layout.slotDir("9.8.0"), { recursive: true });

    // 5. Successful atomic managed update on Windows does NOT stop daemon before staging,
    //    syncs originrouter-windows-service.js + .cmd shims, and switches atomically!
    writeUpdateState(managedStateDir, { rolled_back_from: "9.7.0" });
    let stopCalled = false;
    let refreshedLauncherArg = null;
    const winUpdate = await installLatestVersion({
      stateDir: managedStateDir,
      installContext: managedCtx,
      forceCheck: false,
      currentPlatform: "win32",
      serviceInstalledFn: () => true,
      stopServiceFn: async () => { stopCalled = true; },
      refreshServiceFn: async (opts) => { refreshedLauncherArg = opts.installContext.managed_root; },
      spawnFn: (_cmd, args, opts) => {
        assert.equal(opts.env.npm_config_prefix, undefined, "staging must not inherit stale npm_config_prefix");
        const prefixDir = args[args.indexOf("--prefix") + 1];
        writeFakeStagedPackage(prefixDir, "9.8.0");
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });
    assert.equal(stopCalled, false, "managed slot update must not stop Windows daemon before staging");
    assert.equal(winUpdate.updated, true);
    assert.equal(readUpdateState(managedStateDir).rolled_back_from, null);
    assert.equal(winUpdate.atomic_slot, true);
    assert.equal(winUpdate.previous_version, "1.0.0");
    assert.equal(refreshedLauncherArg, managedRoot);
    assert.equal(existsSync(layout.orCmdPath), true);
    assert.equal(existsSync(layout.originrouterCmdPath), true);
    assert.match(readFileSync(layout.windowsServiceLauncherPath, "utf8"), /9\.8\.0/);
    assert.equal(readInstalledVersion(managedCtx), "9.8.0");
    assert.equal(readActiveManagedState(managedRoot)?.previous_version, "1.0.0");

    // On POSIX too: commit a 9.9.0 version -> switches current & GC prunes 1.0.0 (keeping 9.9.0 + 9.8.0)!
    const staging990 = createStagingDir(managedRoot, "9.9.0");
    writeFakeStagedPackage(staging990, "9.9.0");
    const committed990 = commitStagedSlot(managedRoot, staging990, {
      expectedVersion: "9.9.0",
      currentRunningVersion: "9.8.0",
    });
    assert.equal(committed990.version, "9.9.0");
    assert.equal(committed990.previous_version, "9.8.0");
    assert.deepEqual(listInstalledManagedVersions(managedRoot), ["9.9.0", "9.8.0"]);
    assert.equal(
      execFileSync(process.execPath, [launcherBin, "--version"], { encoding: "utf8" }).trim(),
      "9.9.0",
    );

    // 6. Instant rollback switches back to 9.8.0, dismisses 9.9.0, and launcher immediately runs 9.8.0!
    // A newer slot may already be prepared while the current version is rolled back.
    const preparedVersion = "9.10.0";
    writeFakeStagedPackage(layout.slotDir(preparedVersion), preparedVersion);
    writeUpdateState(managedStateDir, {
      latest_version: preparedVersion,
      latest_channel: "stable",
      staged_version: preparedVersion,
      staged_at: new Date().toISOString(),
      staged_channel: "stable",
      target_version: preparedVersion,
    });
    const rollbackStatusOptions = {
      stateDir: managedStateDir,
      installContext: managedCtx,
      config: autoConfig,
      currentVersion: "9.8.0",
    };
    assert.equal(cachedUpdateStatus(rollbackStatusOptions).state, "ready_to_activate");
    const statusLines = [];
    const originalStatusLog = console.log;
    console.log = (line) => statusLines.push(line);
    try {
      await handleUpdateCommand(["status"], rollbackStatusOptions);
    } finally {
      console.log = originalStatusLog;
    }
    assert.match(statusLines.join("\n"), /Update channel:\s+stable/);
    assert.match(statusLines.join("\n"), /Staged version:\s+9\.10\.0/);

    let rollbackRefreshed = false;
    const rolledBack = await rollbackManagedUpdate({
      stateDir: managedStateDir,
      installContext: managedCtx,
      serviceInstalledFn: () => true,
      refreshServiceFn: async () => { rollbackRefreshed = true; },
    });
    assert.equal(rolledBack.rolled_back, true);
    assert.equal(rolledBack.from_version, "9.9.0");
    assert.equal(rolledBack.to_version, "9.8.0");
    assert.equal(rollbackRefreshed, true);
    assert.equal(readActiveManagedVersion(managedRoot), "9.8.0");
    const rollbackState = readUpdateState(managedStateDir);
    assert.equal(rollbackState.last_result, "rolled_back");
    assert.equal(rollbackState.dismissed_version, "9.9.0");
    for (const key of ["staged_version", "staged_at", "staged_channel", "target_version"]) {
      assert.equal(rollbackState[key], null, key);
    }
    assert.equal(cachedUpdateStatus(rollbackStatusOptions).state, "rolled_back");
    const postRollbackScheduler = new DaemonUpdateScheduler({
      stateDir: managedStateDir,
      readConfigFn: () => autoConfig,
      installContextFn: () => managedCtx,
      inspectUpdateActivityFn: async () => ({ active: false }),
      isServiceInstalledFn: () => true,
      isServiceStoppedByUserFn: () => false,
      spawnDetachedApplyFn: () => assert.fail("rollback must clear the pending activation"),
      now: () => now,
      env: {},
    });
    await postRollbackScheduler.checkIdle();
    now += 180_000;
    await postRollbackScheduler.checkIdle();
    assert.equal(
      execFileSync(process.execPath, [launcherBin, "--version"], { encoding: "utf8" }).trim(),
      "9.8.0",
    );

    // 7. CLI `update rollback --json` works cleanly and non-managed installs reject clearly.
    const originalLog3 = console.log;
    const cliOut = [];
    console.log = (line) => cliOut.push(line);
    try {
      await handleUpdateCommand(["rollback", "--json"], {
        stateDir: managedStateDir,
        config: {},
        installContext: managedCtx,
        serviceInstalledFn: () => false,
      });
    } finally {
      console.log = originalLog3;
    }
    const parsedRollback = JSON.parse(cliOut.join("\n"));
    assert.equal(parsedRollback.rolled_back, true);
    assert.equal(parsedRollback.from_version, "9.8.0");
    assert.equal(parsedRollback.to_version, "9.9.0");

    await assert.rejects(
      rollbackManagedUpdate({ stateDir: managedStateDir, installContext: npmContext }),
      (error) => error.code === "UPDATE_ROLLBACK_UNSUPPORTED",
    );
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

// After an upgrade the completion block is re-applied, because the generated
// script changes between versions. The contract this must not break: a failure
// here can never turn a successful upgrade into a failed command.
const completionHome = mkdtempSync(join(tmpdir(), "originrouter-update-completion-"));
try {
  const env = { HOME: completionHome, SHELL: "/bin/zsh" };

  // Nothing configured: report nothing, so `update` stays silent.
  assert.equal(refreshCompletionAfterUpdate({ shell: "zsh", env }), null);

  // Configured: the block is refreshed and reported.
  mkdirSync(completionHome, { recursive: true });
  writeFileSync(join(completionHome, ".zshrc"), "# mine\n# >>> originrouter completion >>>\nstale\n# <<< originrouter completion <<<\n");
  const refreshed = refreshCompletionAfterUpdate({ shell: "zsh", env });
  assert.equal(refreshed.shell, "zsh");
  assert.equal(refreshed.installed, true);
  assert.deepEqual(refreshed.refreshed, [join(completionHome, ".zshrc")]);
  assert.match(readFileSync(join(completionHome, ".zshrc"), "utf8"), /originrouter completion zsh/);

  // An undetectable shell is simply skipped, not an error.
  assert.equal(refreshCompletionAfterUpdate({ shell: null, env: { HOME: completionHome } }), null);

  // A failure inside the refresh must be swallowed: it runs after a successful
  // upgrade, so throwing here would report a completed update as a failure.
  // A profile path that is a directory (rather than a file) makes the read
  // throw EISDIR — an input the refresh genuinely cannot handle.
  const brokenHome = mkdtempSync(join(tmpdir(), "originrouter-update-broken-"));
  try {
    mkdirSync(join(brokenHome, ".zshrc"));
    assert.doesNotThrow(
      () => refreshCompletionAfterUpdate({ shell: "zsh", env: { HOME: brokenHome } }),
      "completion refresh must never propagate an error",
    );
    assert.equal(refreshCompletionAfterUpdate({ shell: "zsh", env: { HOME: brokenHome } }), null);
  } finally {
    rmSync(brokenHome, { recursive: true, force: true });
  }
} finally {
  rmSync(completionHome, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Human-readable deferred copy, `--force` stop + auto-reopen, and option hints
// ---------------------------------------------------------------------------
{
  // 1. Human-readable deferred messages never leak raw snake_case reason codes
  //    and always tell the user the exact `--force` command to proceed.
  const idleLines = formatDeferredUpdateLines({
    reason: "active_managed_agent",
    activity_details: {
      managed_agents: [{
        session_id: "sess_bg",
        agent_type: "claude",
        title: "Refactor auth",
        status: "running",
        turn_state: "idle",
        idle: true,
        managed_headless: true,
        pid: 4242,
      }],
    },
  });
  assert.match(idleLines.join("\n"), /still open \(idle\)/);
  assert.match(idleLines.join("\n"), /claude — "Refactor auth" \(idle, background, PID 4242\)/);
  assert.match(idleLines.join("\n"), /originrouter update --force/);
  assert.doesNotMatch(idleLines.join("\n"), /active_managed_agent/);

  const rollbackLines = formatDeferredUpdateLines({
    reason: "active_collaboration",
    activity_details: {
      collaborations: [{ run_id: "col_1", title: "Release audit", state: "executing" }],
    },
  }, { action: "rollback" });
  assert.match(rollbackLines.join("\n"), /Rollback paused: 1 collaboration run is currently in progress/);
  assert.match(rollbackLines.join("\n"), /originrouter update rollback --force/);
  assert.doesNotMatch(rollbackLines.join("\n"), /active_collaboration/);

  const unknownLines = formatDeferredUpdateLines({ reason: "daemon_activity_unknown" });
  assert.match(unknownLines.join("\n"), /did not respond in time/);
  assert.match(unknownLines.join("\n"), /originrouter update --force/);
  assert.doesNotMatch(unknownLines.join("\n"), /daemon_activity_unknown/);

  // 2. Unknown flag resembling a top-level command suggests the right command
  //    instead of printing "Unknown Agent Workspace option".
  assert.throws(
    () => parseAgentWorkspaceArgs(["--update"]),
    /Unknown option '--update'\. Did you mean `originrouter update`\?/,
  );
  assert.throws(
    () => parseAgentWorkspaceArgs(["--upgrade"]),
    /Unknown option '--upgrade'\. Did you mean `originrouter upgrade`\?/,
  );

  // 3. `or update --force` stops active agents + pauses collaborations, installs,
  //    refreshes service, auto-reopens background sessions, resumes collaborations,
  //    and gives manual resume commands for interactive terminal sessions.
  const forceDir = mkdtempSync(join(tmpdir(), "originrouter-update-force-"));
  try {
    const pkgDir = join(forceDir, "pkg");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@originrouter/cli", version: "0.7.0" }));
    writeApiToken(forceDir, "f".repeat(64));
    writeFileSync(join(forceDir, "daemon.state.json"), JSON.stringify({ pid: process.pid, localApiPort: 7437 }));
    writeUpdateState(forceDir, {
      latest_version: "9.9.9",
      latest_channel: "stable",
      last_checked_at: new Date().toISOString(),
      last_failure_kind: "lock_contention",
    });

    const installContext = {
      method: "npm",
      command: "npm",
      args: ["install", "--global", "@originrouter/cli@latest"],
      command_string: "npm install -g @originrouter/cli@latest",
      writable: true,
      package_root: pkgDir,
      package_json_path: join(pkgDir, "package.json"),
    };

    // Check `update status` renders human-readable failure kind instead of raw snake_case.
    const statusOut = [];
    const origLogStatus = console.log;
    console.log = (line) => statusOut.push(line);
    try {
      await handleUpdateCommand(["status"], { stateDir: forceDir, config: {}, installContext });
    } finally {
      console.log = origLogStatus;
    }
    assert.match(statusOut.join("\n"), /Last update failure: another update was already running/);
    assert.doesNotMatch(statusOut.join("\n"), /lock_contention/);

    // Live daemon state with 1 background agent (omitting managed_headless/pid to test
    // 0.7.0 catalog enrichment fallback!), 1 interactive terminal agent, and 1 collaboration.
    const apiCalls = [];
    let bgStopped = false;
    let termStopped = false;
    const mockFetch = async (url, init = {}) => {
      const method = (init.method || "GET").toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;
      apiCalls.push({ method, url, body });
      if (url.includes("registry.npmjs.org")) {
        return { ok: true, json: async () => ({ version: "9.9.9" }) };
      }
      const pathname = new URL(url).pathname;
      if (method === "GET" && pathname === "/sessions") {
        return { ok: true, json: async () => ({ sessions: [] }) };
      }
      if (method === "GET" && pathname === "/agent/local/sessions") {
        return {
          ok: true,
          json: async () => ({
            sessions: [
              {
                session_id: "sess_bg_1",
                conversation_id: "conv_bg_1",
                native_session_id: "native_bg_1",
                agent_type: "claude",
                title: "Background Fix",
                status: bgStopped ? "stopped" : "running",
                turn_state: "idle",
                workspace_path: "/tmp/ws-bg",
                model_source: "device",
              },
              {
                session_id: "sess_term_1",
                conversation_id: "conv_term_1",
                native_session_id: "native_term_1",
                agent_type: "codex",
                title: "Terminal Session",
                status: termStopped ? "stopped" : "running",
                turn_state: "running",
                started_by: "local-wrapper",
                managed_headless: false,
                workspace_path: "/tmp/ws-term",
              },
            ],
          }),
        };
      }
      if (method === "GET" && url.includes("/agent/catalog/conversations/conv_bg_1")) {
        return {
          ok: true,
          json: async () => ({
            conversation: {
              conversation_id: "conv_bg_1",
              workspace_id: "ws_bg_1",
              native_session_id: "native_bg_1",
              runs: [{ originrouter_session_id: "sess_bg_1", started_by: "app-remote", pid: 8888, native_config: 1 }],
            },
          }),
        };
      }
      if (method === "GET" && url.includes("/collaboration/local/runs")) {
        return {
          ok: true,
          json: async () => ({
            runs: [{ run_id: "col_9", title: "Release QA", state: "executing" }],
          }),
        };
      }
      if (method === "POST" && url.includes("/agent/local/sessions/sess_bg_1/stop")) {
        bgStopped = true;
        return { ok: true, json: async () => ({ accepted: true }) };
      }
      if (method === "POST" && url.includes("/agent/local/sessions/sess_term_1/stop")) {
        termStopped = true;
        return { ok: true, json: async () => ({ accepted: true }) };
      }
      if (method === "POST" && url.includes("/collaboration/local/runs/col_9/pause")) {
        return { ok: true, json: async () => ({ run: { run_id: "col_9", state: "paused" } }) };
      }
      if (method === "POST" && url.includes("/collaboration/local/runs/col_9/resume")) {
        return { ok: true, json: async () => ({ run: { run_id: "col_9", state: "executing" } }) };
      }
      if (method === "POST" && url.endsWith("/agent/local/launch")) {
        return { ok: true, json: async () => ({ launch: { sessionId: body.sessionId, pid: 9999 } }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
    };

    // First, without `--force`, update is paused with clear explanation & `--force` command.
    const deferredOut = [];
    const origLogDeferred = console.log;
    console.log = (line) => deferredOut.push(line);
    try {
      const deferred = await handleUpdateCommand([], {
        stateDir: forceDir,
        config: {},
        installContext,
        fetchFn: mockFetch,
        serviceInstalledFn: () => true,
      });
      assert.equal(deferred.updated, false);
      assert.equal(deferred.reason, "active_managed_agent");
      assert.equal(deferred.activity_details.managed_agents.length, 2);
    } finally {
      console.log = origLogDeferred;
    }
    assert.match(deferredOut.join("\n"), /2 managed Agent sessions \(active\), 1 collaboration run still open/);
    assert.match(deferredOut.join("\n"), /collaboration: Release QA \(executing\)/);
    assert.match(deferredOut.join("\n"), /originrouter update --force/);
    assert.doesNotMatch(deferredOut.join("\n"), /active_managed_agent/);

    // Now, with `--force`, update stops both agents, pauses collaboration, installs,
    // refreshes service, auto-reopens ONLY the background agent, and resumes collaboration.
    const forcedOut = [];
    const origLogForced = console.log;
    console.log = (line) => forcedOut.push(line);
    try {
      const forced = await handleUpdateCommand(["--force"], {
        stateDir: forceDir,
        config: {},
        installContext,
        fetchFn: mockFetch,
        serviceInstalledFn: () => true,
        refreshServiceFn: async () => {},
        spawnFn: () => {
          const child = new EventEmitter();
          child.stderr = new EventEmitter();
          writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@originrouter/cli", version: "9.9.9" }));
          setImmediate(() => child.emit("exit", 0, null));
          return child;
        },
      });
      assert.equal(forced.updated, true);
      assert.equal(forced.forced, true);
      assert.equal(forced.reopened_agents.length, 1);
      assert.equal(forced.reopened_agents[0].conversation_id, "conv_bg_1");
      assert.equal(forced.manual_reopen_agents.length, 1);
      assert.equal(forced.manual_reopen_agents[0].agent_type, "codex");
      assert.equal(forced.resumed_collaborations.length, 1);
      assert.equal(forced.resumed_collaborations[0].run_id, "col_9");
    } finally {
      console.log = origLogForced;
    }

    const launchCall = apiCalls.find((call) => call.method === "POST" && call.url.endsWith("/agent/local/launch"));
    assert.ok(launchCall, "background managed agent must be reopened via /agent/local/launch");
    assert.equal(launchCall.body.agentType, "claude");
    assert.equal(launchCall.body.workspaceId, "ws_bg_1");
    assert.equal(launchCall.body.resumeConversationId, "conv_bg_1");
    assert.equal(launchCall.body.nativeSessionId, "native_bg_1");
    assert.equal(launchCall.body.inheritPermission, true);
    assert.equal(launchCall.body.provider, undefined, "resumed reopen must not pass provider (avoids INVALID_PROVIDER on native_config)");
    assert.equal(launchCall.body.startedBy, "update-reopen");

    const forcedText = forcedOut.join("\n");
    assert.match(forcedText, /Reopened 1 background Agent session:/);
    assert.match(forcedText, /Background Fix/);
    assert.match(forcedText, /Stopped 1 interactive terminal session/);
    assert.match(forcedText, /cd \/tmp\/ws-term && originrouter codex resume native_term_1/);
    assert.match(forcedText, /Resumed 1 paused collaboration run\./);

    // 3b. `or update --help` shows usage without installing; unknown flags reject cleanly.
    const helpOut = [];
    const origLogHelp = console.log;
    console.log = (line) => helpOut.push(line);
    try {
      await handleUpdateCommand(["--help"], { stateDir: forceDir, config: {}, installContext });
    } finally {
      console.log = origLogHelp;
    }
    assert.match(helpOut.join("\n"), /--force, -f/);
    await assert.rejects(
      handleUpdateCommand(["--bogus-flag"], { stateDir: forceDir, config: {}, installContext }),
      /Unknown option '--bogus-flag' for `originrouter update`/,
    );

    // 3c. When service restart fails after `--force`, background sessions land in
    //     reopen_failed_agents instead of being mislabeled as interactive terminal sessions.
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@originrouter/cli", version: "0.7.0" }));
    writeUpdateState(forceDir, { installed_version: null, last_result: null, latest_version: "9.9.9", latest_channel: "stable" });
    const restartFailed = await installLatestVersion({
      stateDir: forceDir,
      config: {},
      installContext,
      force: true,
      fetchFn: async (url) => {
        if (url.includes("registry.npmjs.org")) return { ok: true, json: async () => ({ version: "9.9.9" }) };
        const pathname = new URL(url).pathname;
        if (pathname === "/agent/local/sessions") {
          return {
            ok: true,
            json: async () => ({
              sessions: [{
                session_id: "sess_bg_only",
                agent_type: "claude",
                title: "BG",
                status: "running",
                managed_headless: true,
                workspace_path: "/tmp/ws-bg",
              }],
            }),
          };
        }
        return { ok: true, json: async () => ({ sessions: [], runs: [] }) };
      },
      serviceInstalledFn: () => true,
      refreshServiceFn: async () => { throw new Error("systemctl start failed"); },
      forceStopActivityFn: async () => ({
        stopped_agents: [{ session_id: "sess_bg_only", agent_type: "claude", title: "BG", reopenable: true, workspace_path: "/tmp/ws-bg" }],
        stopped_sessions: [],
        paused_collaborations: [{ run_id: "col_fail", title: "Collab" }],
        remaining_agents: [],
      }),
      spawnFn: () => {
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@originrouter/cli", version: "9.9.9" }));
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      },
    });
    assert.equal(restartFailed.updated, true);
    assert.equal(restartFailed.reopen_failed_agents.length, 1);
    assert.equal(restartFailed.manual_reopen_agents.length, 0);
    assert.equal(restartFailed.resume_failed_collaborations.length, 1);

    // 3d. Reopen waits for a new daemon PID when expectNewDaemon is true, and
    //     deduplicates duplicate stopped entries sharing the same conversation_id.
    let pollCount = 0;
    const reopenLaunches = [];
    writeFileSync(join(forceDir, "daemon.state.json"), JSON.stringify({ pid: 999999, localApiPort: 7437 }));
    const dedupedReopen = await reopenStoppedUpdateActivity({
      stateDir: forceDir,
      previousDaemonPid: 999999,
      expectNewDaemon: true,
      readyTimeoutMs: 500,
      pollIntervalMs: 1,
      progressStream: null,
      sleepFn: async () => {
        pollCount += 1;
        if (pollCount === 2) {
          writeFileSync(join(forceDir, "daemon.state.json"), JSON.stringify({ pid: process.pid, localApiPort: 7437 }));
        }
      },
      fetchFn: async (url, init = {}) => {
        const method = (init.method || "GET").toUpperCase();
        if (method === "POST" && url.endsWith("/agent/local/launch")) {
          const body = JSON.parse(init.body);
          reopenLaunches.push(body);
          return { ok: true, json: async () => ({ launch: { sessionId: body.sessionId, pid: 7777 } }) };
        }
        return { ok: true, json: async () => ({ sessions: [] }) };
      },
      stopped: {
        stopped_agents: [
          {
            session_id: "sess_dup_1",
            conversation_id: "conv_dup",
            native_session_id: "nat_dup",
            agent_type: "claude",
            title: "Same Conv",
            reopenable: true,
            workspace_id: "ws_dup",
            workspace_path: "/tmp/ws-dup",
          },
          {
            session_id: "sess_dup_2",
            conversation_id: "conv_dup",
            native_session_id: "nat_dup",
            agent_type: "claude",
            title: "Same Conv",
            reopenable: true,
            workspace_id: "ws_dup",
            workspace_path: "/tmp/ws-dup",
          },
        ],
        paused_collaborations: [],
      },
    });
    assert.equal(pollCount >= 2, true, "must wait until daemon.state.json transitions off previousDaemonPid");
    assert.equal(reopenLaunches.length, 1, "must not launch duplicate sessions for the same conversation_id");
    assert.equal(dedupedReopen.reopened_agents.length, 1);

    // 3e. Real in-process contract verification: AgentCatalog + ExternalAgentRegistry
    //     + ManagedAgentSupervisor.start() accepts the exact payload built by
    //     reopenStoppedUpdateActivity() with native_config=1 and resumes cleanly.
    const realStateDir = join(forceDir, "real-integration");
    const realWorkspaceDir = join(forceDir, "real-workspace");
    mkdirSync(realStateDir, { recursive: true });
    mkdirSync(realWorkspaceDir, { recursive: true });
    writeApiToken(realStateDir, "e".repeat(64));
    writeFileSync(join(realStateDir, "daemon.state.json"), JSON.stringify({ pid: process.pid, localApiPort: 7437 }));
    const catalog = new AgentCatalog({ stateDir: realStateDir });
    try {
      const trustedWs = catalog.trustWorkspace(realWorkspaceDir, { deviceId: "dev_real" });
      const registry = new ExternalAgentRegistry({ catalog });
      registry.register({
        sessionId: "sess_real_old",
        conversationId: "conv_real_1",
        runId: "run_real_1",
        agent: "claude",
        runtime: "claude-sdk",
        title: "Real Background Session",
        deviceId: "dev_real",
        cwd: trustedWs.canonical_path,
        pid: 43210,
        nativeSessionId: "claude_nat_real_1",
        nativeConfig: true,
        startedBy: "app-remote",
        managed: true,
      });
      const projected = registry.list({ includeCollaboration: false });
      assert.equal(projected.length, 1);
      assert.equal(projected[0].managed_headless, true);
      assert.equal(projected[0].workspace_id, trustedWs.workspace_id);
      assert.equal(projected[0].pid, 43210);
      // Simulate forceStopUpdateActivity stopping/unregistering the old run
      // before the updated daemon reopens the conversation.
      registry.unregister("sess_real_old", { status: "stopped" });

      const spawnedArgs = [];
      const supervisor = new ManagedAgentSupervisor({
        catalog,
        registry,
        deviceId: "dev_real",
        deviceName: "TestMac",
        relayUrl: "https://relay.example",
        spawnFn: (_node, args) => {
          spawnedArgs.push(args);
          const child = new EventEmitter();
          child.pid = 54321;
          child.stderr = new EventEmitter();
          child.unref = () => {};
          setImmediate(() => child.emit("spawn"));
          return child;
        },
      });
      const realReopen = await reopenStoppedUpdateActivity({
        stateDir: realStateDir,
        progressStream: null,
        stopped: {
          stopped_agents: [{
            ...projected[0],
            reopenable: true,
            native_config: true,
          }],
          paused_collaborations: [],
        },
        fetchFn: async (url, init = {}) => {
          const method = (init.method || "GET").toUpperCase();
          const pathname = new URL(url).pathname;
          if (method === "GET" && pathname === "/agent/local/sessions") {
            return { ok: true, json: async () => ({ sessions: registry.list({ includeCollaboration: false }) }) };
          }
          if (method === "POST" && pathname === "/agent/local/launch") {
            const launch = await supervisor.start(JSON.parse(init.body));
            return { ok: true, json: async () => ({ launch }) };
          }
          return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
        },
      });
      assert.equal(realReopen.reopen_failed_agents.length, 0, JSON.stringify(realReopen.reopen_failed_agents));
      assert.equal(realReopen.reopened_agents.length, 1);
      assert.equal(spawnedArgs.length, 1);
      assert.ok(spawnedArgs[0].includes("--resume"), "reopened supervisor process must receive --resume");
      assert.ok(spawnedArgs[0].includes("claude_nat_real_1"));
      assert.ok(spawnedArgs[0].includes("--native-config"));
    } finally {
      catalog.close();
    }

    // 4. Stuck agent fallback: kills PID and unregisters if session.stop is ignored.
    const killed = [];
    let unregistered = false;
    const stuckStop = await forceStopUpdateActivity({
      stateDir: forceDir,
      activity: {
        daemon_running: true,
        active: true,
        reason: "active_managed_agent",
        details: {
          sessions: [],
          collaborations: [],
          managed_agents: [{
            session_id: "sess_stuck",
            agent_type: "claude",
            title: "Stuck",
            status: "running",
            turn_state: "running",
            pid: 55555,
            managed_headless: true,
            workspace_path: "/tmp/ws-stuck",
          }],
        },
      },
      fetchFn: async (url, init = {}) => {
        if ((init.method || "GET").toUpperCase() === "POST" && url.includes("/unregister")) {
          unregistered = true;
          return { ok: true, json: async () => ({ status: "stopped" }) };
        }
        return {
          ok: true,
          json: async () => ({
            sessions: [{ session_id: "sess_stuck", status: "running" }],
          }),
        };
      },
      sleepFn: async () => {},
      killFn: (pid, signal) => {
        killed.push([pid, signal]);
        return true;
      },
      stopTimeoutMs: 0,
      pollIntervalMs: 0,
      progressStream: null,
    });
    assert.deepEqual(killed, [[55555, "SIGTERM"]]);
    assert.equal(unregistered, true);
    assert.deepEqual(stuckStop.remaining_agents, []);

    // 5. Failed install after `--force` stop still attempts best-effort reopen.
    let reopenedAfterFailure = false;
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@originrouter/cli", version: "0.7.0" }));
    writeUpdateState(forceDir, {
      installed_version: null,
      last_result: null,
      latest_version: "9.9.9",
      latest_channel: "stable",
    });
    await assert.rejects(
      installLatestVersion({
        stateDir: forceDir,
        config: {},
        installContext,
        force: true,
        fetchFn: async (url) => {
          if (url.includes("registry.npmjs.org")) {
            return { ok: true, json: async () => ({ version: "9.9.9" }) };
          }
          if (url.endsWith("/agent/local/sessions")) {
            return {
              ok: true,
              json: async () => ({
                sessions: [{
                  session_id: "sess_bg_fail",
                  agent_type: "claude",
                  status: "running",
                  managed_headless: true,
                  workspace_path: "/tmp/ws-bg",
                }],
              }),
            };
          }
          return { ok: true, json: async () => ({ sessions: [], runs: [] }) };
        },
        serviceInstalledFn: () => false,
        forceStopActivityFn: async () => ({
          stopped_agents: [{ session_id: "sess_bg_fail", agent_type: "claude", reopenable: true, workspace_path: "/tmp/ws-bg" }],
          stopped_sessions: [],
          paused_collaborations: [],
          remaining_agents: [],
        }),
        reopenActivityFn: async () => {
          reopenedAfterFailure = true;
          return { reopened_agents: [], reopen_failed_agents: [], manual_reopen_agents: [], resumed_collaborations: [], resume_failed_collaborations: [] };
        },
        spawnFn: () => {
          const child = new EventEmitter();
          child.stderr = new EventEmitter();
          setImmediate(() => child.emit("exit", 1, null));
          return child;
        },
      }),
      (error) => error.code === "UPDATE_INSTALL_FAILED",
    );
    assert.equal(reopenedAfterFailure, true, "failed --force update should attempt to reopen stopped background agents");
  } finally {
    rmSync(forceDir, { recursive: true, force: true });
  }
}

console.log("update tests ok");
