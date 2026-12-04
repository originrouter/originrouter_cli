import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { cachedUpdateStatus, checkForUpdate, resolveNpmLatestUrl, updateCheckIsDue } from "../src/update/checker.js";
import {
  inspectUpdateActivity,
  installLatestVersion,
  refreshInstalledService,
  rollbackManagedUpdate,
  runInstaller,
  stopInstalledService,
} from "../src/update/coordinator.js";
import { writeApiToken } from "../src/persistence/authToken.js";
import { detectInstallContext, readInstalledVersion } from "../src/update/installContext.js";
import {
  commitStagedSlot,
  createStagingDir,
  listInstalledManagedVersions,
  managedLayout,
  readActiveManagedState,
  readActiveManagedVersion,
} from "../src/update/managedSlots.js";
import { renderUpdatePrompt, updateSelectionForKey } from "../src/update/prompt.js";
import { compareSemver, isNewerVersion } from "../src/update/semver.js";
import { setUpdateMode, updateModeFromConfig } from "../src/update/settings.js";
import {
  acquireUpdateLock,
  dismissUpdateVersion,
  isUpdateLockActive,
  readUpdateLock,
  readUpdateState,
  updateLockPath,
  writeUpdateState,
} from "../src/update/state.js";
import { handleStartupUpdate, handleUpdateCommand, refreshCompletionAfterUpdate } from "../src/commands/update.js";
import { VERSION } from "../src/constants.js";

const root = mkdtempSync(join(tmpdir(), "originrouter-update-test-"));

try {
  assert.equal(compareSemver("0.2.1", "0.2.0"), 1);
  assert.equal(compareSemver("0.2.1-beta.1", "0.2.1"), -1);
  assert.equal(compareSemver("v1.0.0", "1.0.0"), 0);
  assert.equal(isNewerVersion("0.3.0", "0.2.9"), true);
  assert.equal(compareSemver("invalid", "0.2.1"), null);

  assert.equal(updateModeFromConfig({}), "prompt");
  assert.equal(updateModeFromConfig(setUpdateMode({}, "auto")), "auto");
  assert.throws(() => setUpdateMode({}, "sometimes"), /prompt, auto, or off/);

  const stateDir = join(root, "state");
  writeUpdateState(stateDir, { latest_version: "0.2.2" });
  assert.equal(readUpdateState(stateDir).latest_version, "0.2.2");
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
  const npmContext = detectInstallContext({
    packageRoot: npmRoot,
    entryPath: join(npmRoot, "bin", "originrouter.js"),
  });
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
    now: new Date("2026-08-23T11:00:00.000Z"),
  }), false);

  const failureDir = join(root, "failure");
  await assert.rejects(
    () => checkForUpdate({
      stateDir: failureDir,
      force: true,
      fetchFn: async () => ({ ok: false, status: 503 }),
    }),
    (error) => error.code === "UPDATE_CHECK_FAILED",
  );
  assert.equal(readUpdateState(failureDir).last_checked_at, undefined);
  assert.equal(updateCheckIsDue(readUpdateState(failureDir)), true);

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
    last_checked_at: checkedAt.toISOString(),
  });
  const dismissed = await handleStartupUpdate({
    stateDir: startupDir,
    config: { updates: { mode: "prompt" } },
    installContext: npmContext,
    promptFn: async () => "dismiss",
  });
  assert.equal(dismissed.continue, true);
  assert.equal(readUpdateState(startupDir).dismissed_version, "9.9.9");

  const failedStartupDir = join(root, "failed-startup");
  writeUpdateState(failedStartupDir, {
    latest_version: "9.9.9",
    last_checked_at: checkedAt.toISOString(),
  });
  const originalLog = console.log;
  console.log = () => {};
  let failedStartup;
  try {
    failedStartup = await handleStartupUpdate({
      stateDir: failedStartupDir,
      config: { updates: { mode: "prompt" } },
      installContext: npmContext,
      promptFn: async () => "update",
      installFn: async () => { throw new Error("simulated install failure"); },
    });
  } finally {
    console.log = originalLog;
  }
  assert.equal(failedStartup.continue, true);
  assert.match(failedStartup.error.message, /simulated install failure/);

  const installDir = join(root, "install");
  writeUpdateState(installDir, {
    latest_version: "9.9.9",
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
    writeUpdateState(refreshDir, { latest_version: "9.9.9" });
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
  writeUpdateState(stopFailureDir, { latest_version: "9.9.9" });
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
  writeUpdateState(refreshFailureDir, { latest_version: "9.9.9" });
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
    stateDir: checkDir,
    config: { updates: { mode: "auto" } },
    currentVersion: "0.2.1",
    installContext: npmContext,
  });
  assert.equal(status.mode, "auto");
  assert.equal(status.update_available, true);

  const mismatchDir = join(root, "mismatch");
  writeUpdateState(mismatchDir, {
    latest_version: "9.9.9",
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
    writeUpdateState(waitInterruptDir, { latest_version: "9.9.9", last_result: "installing" });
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
    writeUpdateState(winRecoveryDir, { latest_version: "9.9.9" });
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

  // POSIX global prefix detection pins npm_config_prefix and checks bin writability.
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
    const prefixInstallDir = join(root, "prefix-pin");
    writeUpdateState(prefixInstallDir, { latest_version: "9.9.9" });
    await installLatestVersion({
      stateDir: prefixInstallDir,
      installContext: posixCtx,
      forceCheck: false,
      serviceInstalledFn: () => false,
      readInstalledVersionFn: () => "9.9.9",
      spawnFn: (_cmd, _args, options) => {
        spawnedEnv = options.env;
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      },
    });
    assert.equal(spawnedEnv.npm_config_prefix, prefixRoot);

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
  {
    const autoDir = join(root, "startup-auto-completion");
    const autoHome = join(root, "startup-auto-home");
    mkdirSync(autoHome, { recursive: true });
    writeFileSync(
      join(autoHome, ".zshrc"),
      "# >>> originrouter completion >>>\nstale\n# <<< originrouter completion <<<\n",
    );
    // Deliberately omit last_checked_at so a racing background check would have fired previously.
    writeUpdateState(autoDir, { latest_version: "9.9.9" });
    let fetchCalled = false;
    let receivedWaitForLock;
    const originalLog2 = console.log;
    console.log = () => {};
    let autoOutcome;
    try {
      autoOutcome = await handleStartupUpdate({
        stateDir: autoDir,
        config: { updates: { mode: "auto" } },
        installContext: { ...npmContext, writable: true },
        fetchFn: async () => { fetchCalled = true; return { ok: true, json: async () => ({ version: "9.9.9" }) }; },
        installFn: async (opts) => {
          receivedWaitForLock = opts.waitForLock;
          return { updated: true, from_version: VERSION, to_version: "9.9.9" };
        },
        shell: "zsh",
        env: { HOME: autoHome, SHELL: "/bin/zsh" },
      });
    } finally {
      console.log = originalLog2;
    }
    assert.equal(autoOutcome.continue, false);
    assert.equal(fetchCalled, false, "background checkForUpdate must not race with active installFn");
    assert.equal(receivedWaitForLock, false, "automatic startup updates must not block waiting on another lock");
    assert.equal(autoOutcome.result.completion?.installed, true);
  }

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
    writeUpdateState(managedStateDir, { latest_version: "9.8.0" });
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
    writeUpdateState(managedStateDir, { latest_version: "9.8.0" });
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

    // 5. Successful atomic managed update on Windows does NOT stop daemon before staging,
    //    syncs originrouter-windows-service.js + .cmd shims, and switches atomically!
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
    assert.equal(readUpdateState(managedStateDir).last_result, "rolled_back");
    assert.equal(readUpdateState(managedStateDir).dismissed_version, "9.9.0");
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

console.log("update tests ok");
