import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { runDoctorChecks } from "../src/commands/doctor.js";
import { writeApiToken } from "../src/persistence/authToken.js";
import { installLatestVersion, runInstallerWithRetry } from "../src/update/coordinator.js";
import { detectInstallContext, readInstalledVersion } from "../src/update/installContext.js";
import { commitStagedSlot, createStagingDir, readActiveManagedVersion } from "../src/update/managedSlots.js";
import {
  cleanupStaleNpmUpdateDirs, createNpmStagingDir, NPM_UPDATE_LOCK, resolveNpmStagePaths,
  swapStagedNpmInstall, verifyStagedNpmPackage,
} from "../src/update/npmStaging.js";
import { acquireUpdateLock, readUpdateState, writeUpdateState } from "../src/update/state.js";
import { resolveWindowsCmdExe } from "../src/utils/spawn.js";

const OLD = "1.0.0";
const NEXT = "9.9.9";
const ENTRY = join("bin", "originrouter.js");
const PACKAGE = join("node_modules", "@originrouter", "cli");

function writePackage(dir, version, { name = "@originrouter/cli", bin = { originrouter: ENTRY, or: ENTRY }, dependencies } = {}) {
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, bin, dependencies }));
  const extra = dependencies ? ' + " " + require("or-test-dep")' : "";
  writeFileSync(join(dir, ENTRY), '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(version) + extra + ');\n', { mode: 0o755 });
}

function fixture(t, platform = process.platform, { legacy = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "or-npm-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = join(root, "prefix");
  const live = platform === "win32" ? join(prefix, PACKAGE) : join(prefix, "lib", PACKAGE);
  const binDir = platform === "win32" ? prefix : join(prefix, "bin");
  const shim = join(binDir, "originrouter");
  writePackage(live, OLD);
  mkdirSync(binDir, { recursive: true });
  if (platform === "win32") {
    for (const suffix of ["", ".cmd", ".ps1"]) writeFileSync(shim + suffix, "old shim " + suffix);
  } else {
    symlinkSync(join("..", "lib", PACKAGE, ENTRY), shim);
  }
  const detected = detectInstallContext({ packageRoot: live, platformName: platform });
  const installContext = legacy ? { ...detected, npm_prefix: null } : detected;
  const paths = resolveNpmStagePaths(installContext, platform);
  const stateDir = join(root, "state");
  const signalTarget = new EventEmitter();
  const notices = [];
  writeUpdateState(stateDir, { latest_version: NEXT, latest_channel: "stable", last_result: "idle" });
  const options = {
    stateDir, installContext, currentPlatform: platform, signalTarget, forceCheck: false,
    serviceInstalledFn: () => false,
    progressStream: { isTTY: true, write: (line) => notices.push(line) },
  };
  function stage(args) {
    assert.ok(args.includes("--global"));
    const stageDir = args[args.indexOf("--prefix") + 1];
    assert.equal(dirname(stageDir), paths.scopeDir);
    writePackage(join(stageDir, paths.stagedCliSubpath), NEXT);
    if (platform === "win32") {
      for (const name of ["originrouter", "or"]) {
        for (const suffix of ["", ".cmd", ".ps1"]) {
          writeFileSync(join(stageDir, name + suffix), "new shim " + name + suffix);
        }
      }
    }
    return stageDir;
  }
  function assertClean() {
    assert.deepEqual(readdirSync(paths.scopeDir), ["cli"]);
    assert.equal(existsSync(join(stateDir, "update.lock")), false);
    assert.equal(signalTarget.listenerCount("SIGINT"), 0);
    assert.equal(signalTarget.listenerCount("SIGTERM"), 0);
  }
  function activity(isActive) {
    writeApiToken(stateDir, "a".repeat(64));
    writeFileSync(join(stateDir, "daemon.state.json"), JSON.stringify({ pid: process.pid, localApiPort: 34567 }));
    return async (url) => Response.json(String(url).endsWith("/agent/local/sessions") && isActive()
      ? { sessions: [{ session_id: "agent-1", agent_type: "codex", status: "running" }] } : { sessions: [], runs: [] });
  }
  return { root, prefix, live, shim, paths, stateDir, signalTarget, notices, options, stage, assertClean, activity };
}

function complete(code = 0) {
  const child = new EventEmitter();
  queueMicrotask(() => child.emit("exit", code));
  return child;
}

function hanging() {
  const child = new EventEmitter();
  child.kill = (signal) => {
    queueMicrotask(() => child.emit("exit", null, signal));
    return true;
  };
  return child;
}

test("real offline npm global staging carries nested dependencies and leaves both aliases working", (t) => {
  const f = fixture(t);
  rmSync(f.prefix, { recursive: true, force: true });
  const npmCli = process.env.npm_execpath;
  function npm(args, cwd = f.root) {
    const flags = [...args, "--offline", "--no-audit", "--no-fund", "--cache", join(f.root, "npm-cache")];
    const options = { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
    if (npmCli) return execFileSync(process.execPath, [npmCli, ...flags], options).trim();
    return execFileSync("npm", flags, options).trim();
  }
  function pack(dir) {
    return join(f.root, npm(["pack", "--pack-destination", f.root], dir));
  }
  function run(bin) {
    const options = { encoding: "utf8" };
    return (process.platform === "win32"
      ? execFileSync(resolveWindowsCmdExe(), ["/d", "/s", "/c", '""' + bin + '.cmd""'], {
          ...options,
          windowsVerbatimArguments: true,
        })
      : execFileSync(bin, [], options)).trim();
  }
  const dep = join(f.root, "dep");
  mkdirSync(dep);
  writeFileSync(join(dep, "package.json"), '{"name":"or-test-dep","version":"1.0.0","main":"index.js"}');
  writeFileSync(join(dep, "index.js"), 'module.exports = "dependency-ok";');
  const dependencies = { "or-test-dep": "file:" + pack(dep) };
  const oldPackage = join(f.root, "old");
  const newPackage = join(f.root, "new");
  writePackage(oldPackage, OLD, { dependencies });
  writePackage(newPackage, NEXT, { dependencies });
  const install = ["install", "--global", "--prefix"];
  npm([...install, f.prefix, pack(oldPackage)]);
  assert.equal(run(f.shim), OLD + " dependency-ok");

  const stageDir = createNpmStagingDir(f.paths.scopeDir);
  npm([...install, stageDir, "--include=optional", pack(newPackage)]);
  assert.equal(run(f.shim), OLD + " dependency-ok");
  const verified = verifyStagedNpmPackage(stageDir, {
    expectedVersion: NEXT,
    smokeTestFn({ entryPath }) {
      return { ok: execFileSync(process.execPath, [entryPath, "--version"], { encoding: "utf8" }).trim() === NEXT + " dependency-ok" };
    },
  });
  assert.ok(existsSync(join(verified.stagedCliDir, "node_modules", "or-test-dep", "index.js")));
  const alias = join(dirname(f.shim), "or");
  rmSync(process.platform === "win32" ? alias + ".cmd" : alias);
  swapStagedNpmInstall({ ...f.paths, stageDir, stagedCliDir: verified.stagedCliDir });
  assert.equal(run(f.shim), NEXT + " dependency-ok");
  assert.equal(run(alias), NEXT + " dependency-ok");
  if (process.platform !== "win32") assert.equal(readlinkSync(alias), readlinkSync(f.shim));
  f.assertClean();
});

test("single Ctrl+C in staging leaves the installation and its shim alone", async (t) => {
  const f = fixture(t);
  const before = readFileSync(join(f.live, ENTRY));
  await assert.rejects(installLatestVersion({
    ...f.options,
    spawnFn: () => {
      queueMicrotask(() => f.signalTarget.emit("SIGINT"));
      return hanging();
    },
  }), { code: "UPDATE_INTERRUPTED", message: /existing installation was not modified/ });
  assert.deepEqual(readFileSync(join(f.live, ENTRY)), before);
  assert.equal(readInstalledVersion(f.options.installContext), OLD);
  assert.ok(existsSync(f.shim));
  assert.equal(readUpdateState(f.stateDir).last_result, "interrupted");
  f.assertClean();
});

test("cleans stale stages and retired artifacts before starting npm", async (t) => {
  const f = fixture(t);
  const stale = [".cli-7eldGhyJ", ".or-s-dead01", ".or-b-dead02"].map((name) => join(f.paths.scopeDir, name));
  for (const dir of stale) {
    mkdirSync(dir);
    writeFileSync(join(dir, "junk"), "nonempty");
  }
  writeFileSync(join(dirname(f.shim), ".originrouter-Ab1234"), "retired");
  const result = await installLatestVersion({
    ...f.options,
    spawnFn: (_cmd, args, { env }) => {
      assert.ok(stale.every((dir) => !existsSync(dir)));
      assert.equal(env.npm_config_prefix, undefined);
      assert.equal(env.NPM_CONFIG_PREFIX, undefined);
      f.stage(args);
      return complete();
    },
  });
  assert.equal(result.staged_swap, true);
  assert.equal(result.atomic_slot, false);
  assert.equal(readInstalledVersion(f.options.installContext), NEXT);
  assert.equal(existsSync(join(dirname(f.shim), ".originrouter-Ab1234")), false);
  f.assertClean();
});

test("rolling back a failed second rename restores the old package", (t) => {
  const f = fixture(t);
  const stageDir = createNpmStagingDir(f.paths.scopeDir);
  const stagedCliDir = join(stageDir, f.paths.stagedCliSubpath);
  writePackage(stagedCliDir, NEXT);
  const before = readFileSync(join(f.live, ENTRY));
  assert.throws(() => swapStagedNpmInstall({
    ...f.paths, stageDir, stagedCliDir,
    rename(source, target) {
      if (source === stagedCliDir) throw Object.assign(new Error("second rename failed"), { code: "EIO" });
      renameSync(source, target);
    },
  }), /second rename failed/);
  assert.deepEqual(readFileSync(join(f.live, ENTRY)), before);
  f.assertClean();
});

test("rolls back already changed Windows shims with the package", (t) => {
  const f = fixture(t, "win32");
  const stageDir = createNpmStagingDir(f.paths.scopeDir);
  f.stage(["--global", "--prefix", stageDir]);
  assert.throws(() => swapStagedNpmInstall({
    ...f.paths, currentPlatform: "win32", stageDir, stagedCliDir: join(stageDir, f.paths.stagedCliSubpath),
    rename(source, target) {
      if (target === f.shim + ".ps1") throw Object.assign(new Error("shim sync failed"), { code: "EIO" });
      renameSync(source, target);
    },
  }), /shim sync failed/);
  assert.equal(readInstalledVersion(f.options.installContext), OLD);
  for (const suffix of ["", ".cmd", ".ps1"]) {
    assert.equal(readFileSync(f.shim + suffix, "utf8"), "old shim " + suffix);
  }
  f.assertClean();
});

test("keeps the only usable backup when rollback fails and restores it on the next cleanup", (t) => {
  const f = fixture(t);
  const stageDir = createNpmStagingDir(f.paths.scopeDir);
  const stagedCliDir = join(stageDir, f.paths.stagedCliSubpath);
  writePackage(stagedCliDir, NEXT);
  assert.throws(() => swapStagedNpmInstall({
    ...f.paths, stageDir, stagedCliDir,
    rename(source, target) {
      if (target === f.live) throw Object.assign(new Error("rename to live failed"), { code: "EIO" });
      renameSync(source, target);
    },
  }), (error) => existsSync(join(error.backup_dir, ENTRY)));
  assert.equal(existsSync(f.live), false);
  assert.equal(cleanupStaleNpmUpdateDirs(f.paths.scopeDir, {
    binDir: f.paths.binDir, currentPlatform: process.platform,
  }).restored, true);
  assert.equal(readInstalledVersion(f.options.installContext), OLD);
  f.assertClean();
});

for (const scenario of ["download fails", "stop fails", "success"]) {
  test("Windows staged npm: " + scenario, async (t) => {
    const f = fixture(t, "win32");
    const steps = [];
    const result = installLatestVersion({
      ...f.options, serviceInstalledFn: () => true,
      readInstalledVersionFn(context) {
        const version = readInstalledVersion(context);
        assert.equal(version, NEXT);
        steps.push("swap");
        return version;
      },
      spawnFn: (_cmd, args) => {
        steps.push("stage");
        if (scenario === "download fails") return complete(1);
        f.stage(args);
        return complete();
      },
      async stopServiceFn(options) {
        assert.equal(readInstalledVersion(f.options.installContext), OLD);
        assert.equal(options.signalTarget, null);
        steps.push("stop");
        if (scenario === "stop fails") throw new Error("stop failed");
      },
      async refreshServiceFn() { steps.push("refresh"); },
    });
    if (scenario === "success") {
      assert.equal((await result).updated, true);
      assert.deepEqual(steps, ["stage", "stop", "swap", "refresh"]);
      assert.equal(readFileSync(f.shim + ".cmd", "utf8"), "new shim originrouter.cmd");
      assert.equal(readFileSync(f.shim + ".ps1", "utf8"), "new shim originrouter.ps1");
    } else {
      await assert.rejects(result, { code: scenario === "download fails" ? "UPDATE_INSTALL_FAILED" : "UPDATE_SERVICE_STOP_FAILED" });
      assert.deepEqual(steps, scenario === "download fails" ? ["stage"] : ["stage", "stop"]);
      assert.equal(readInstalledVersion(f.options.installContext), OLD);
    }
    f.assertClean();
  });
}

for (const fail of [true, false]) {
  test("--force " + (fail ? "leaves Agents running on download failure" : "stages before stopping and reopens new activity"), async (t) => {
    const f = fixture(t);
    const steps = [];
    let active = fail;
    const result = installLatestVersion({
      ...f.options, force: true, serviceInstalledFn: () => true, fetchFn: f.activity(() => active),
      readInstalledVersionFn(context) {
        steps.push("swap");
        return readInstalledVersion(context);
      },
      spawnFn: (_cmd, args) => {
        steps.push("stage");
        if (fail) return complete(1);
        f.stage(args);
        active = true;
        return complete();
      },
      async stopServiceFn() {},
      async forceStopActivityFn({ activity }) {
        steps.push("forceStop");
        assert.equal(activity.details.managed_agents[0].session_id, "agent-1");
        return { stopped_agents: [{ session_id: "agent-1" }] };
      },
      async refreshServiceFn() { steps.push("refresh"); },
      async reopenActivityFn({ stopped }) {
        steps.push("reopen");
        assert.deepEqual(stopped.stopped_agents, [{ session_id: "agent-1" }]);
        return {};
      },
    });
    if (fail) {
      await assert.rejects(result, { code: "UPDATE_INSTALL_FAILED" });
      assert.deepEqual(steps, ["stage"]);
    } else {
      assert.equal((await result).updated, true);
      assert.deepEqual(steps, ["stage", "forceStop", "swap", "refresh", "reopen"]);
    }
    f.assertClean();
  });
}

test("automatic update defers when a session starts during staging", async (t) => {
  const f = fixture(t);
  let active = false;
  const result = await installLatestVersion({
    ...f.options, automatic: true, fetchFn: f.activity(() => active),
    spawnFn: (_cmd, args) => {
      f.stage(args);
      active = true;
      return complete();
    },
    forceStopActivityFn: () => assert.fail("automatic update must not stop new activity"),
  });
  assert.equal(result.reason, "active_managed_agent");
  assert.equal(readInstalledVersion(f.options.installContext), OLD);
  assert.equal(readUpdateState(f.stateDir).last_result, "idle");
  f.assertClean();
});

test("managed --force verifies its slot before stopping Agents and keeps the rollback contract", async (t) => {
  const f = fixture(t);
  const managed = join(f.root, "managed");
  const initial = createStagingDir(managed, OLD);
  writePackage(join(initial, PACKAGE), OLD);
  commitStagedSlot(managed, initial, { expectedVersion: OLD, activate: true });
  const steps = [];
  const result = await installLatestVersion({
    ...f.options, force: true, fetchFn: f.activity(() => true),
    installContext: detectInstallContext({ packageRoot: join(managed, "versions", OLD, PACKAGE) }),
    spawnFn: (_cmd, args) => {
      steps.push("stage");
      writePackage(join(args[args.indexOf("--prefix") + 1], PACKAGE), NEXT);
      return complete();
    },
    async forceStopActivityFn() {
      steps.push("stop");
      assert.equal(readActiveManagedVersion(managed), OLD);
      return { stopped_agents: [] };
    },
    async reopenActivityFn() {
      steps.push("reopen");
      assert.equal(readActiveManagedVersion(managed), NEXT);
      return {};
    },
  });
  assert.deepEqual(steps, ["stage", "stop", "reopen"]);
  assert.equal(result.atomic_slot, true);
  assert.equal(result.staged_swap, false);
  assert.equal(result.previous_version, OLD);
  f.assertClean();
});

test("staged package healing cannot write to paths in the live prefix", async (t) => {
  const f = fixture(t);
  let attempts = 0;
  await assert.rejects(installLatestVersion({
    ...f.options,
    spawnFn: (_cmd, args) => {
      attempts += 1;
      f.stage(args);
      return complete();
    },
    integrityCheckFn: () => ({ ok: false, missingPackages: ["missing-native@1.0.0"], healPrefixDir: f.live }),
  }), { code: "UPDATE_INTEGRITY_FAILED" });
  assert.equal(attempts, 1);
  assert.equal(readInstalledVersion(f.options.installContext), OLD);
  f.assertClean();
});

test("retry delay handles Ctrl+C promptly and removes its handlers", async () => {
  const signalTarget = new EventEmitter();
  const before = performance.now();
  let attempts = 0;
  const retry = runInstallerWithRetry("npm", [], {
    signalTarget, retryDelayMs: 5_000, progressStream: { write() {} },
    spawnFn() {
      attempts += 1;
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("error", Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" })));
      return child;
    },
  });
  const interrupt = setTimeout(() => signalTarget.emit("SIGINT"), 20);
  try {
    await assert.rejects(retry, { code: "UPDATE_INTERRUPTED" });
    assert.ok(performance.now() - before < 200);
    assert.equal(attempts, 1);
    assert.equal(signalTarget.listenerCount("SIGINT"), 0);
    assert.equal(signalTarget.listenerCount("SIGTERM"), 0);
  } finally {
    clearTimeout(interrupt);
  }
});

test("deferred Ctrl+C followed by a transient install failure prevents retry", async () => {
  const signalTarget = new EventEmitter();
  let attempts = 0;
  await assert.rejects(runInstallerWithRetry("npm", [], {
    signalTarget, interruptMode: "defer-then-force", retryDelayMs: 0,
    progressStream: { isTTY: true, write() {} },
    spawnFn() {
      attempts += 1;
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => {
        signalTarget.emit("SIGINT");
        child.stderr.emit("data", "ECONNRESET");
        child.emit("exit", 1);
      });
      return child;
    },
  }), { code: "UPDATE_INTERRUPTED" });
  assert.equal(attempts, 1);
});

for (const recover of [true, false]) {
  test("forced legacy npm interruption " + (recover ? "restores the retired install" : "skips Agent reopen when damaged"), async (t) => {
    const f = fixture(t, "linux", { legacy: true });
    const retired = join(f.paths.scopeDir, ".cli-7eldGhyJ");
    const signals = [];
    let reopened = 0;
    await assert.rejects(installLatestVersion({
      ...f.options, force: true, fetchFn: f.activity(() => true),
      installerKillGraceMs: 5, installerForceKillWaitMs: 20,
      forceStopActivityFn: async () => ({ stopped_agents: [{ session_id: "agent-1" }] }),
      reopenActivityFn: async () => { reopened += 1; },
      spawnFn() {
        if (recover) {
          renameSync(f.live, retired);
          renameSync(f.shim, join(dirname(f.shim), ".originrouter-7eldGhyJ"));
        }
        mkdirSync(f.live, { recursive: true });
        rmSync(join(f.live, ENTRY), { force: true });
        queueMicrotask(() => {
          f.signalTarget.emit("SIGINT");
          f.signalTarget.emit("SIGINT");
        });
        const child = new EventEmitter();
        child.kill = (signal) => {
          signals.push(signal);
          if (signal === "SIGKILL") queueMicrotask(() => child.emit("exit", null, signal));
          return true;
        };
        return child;
      },
    }), {
      code: "UPDATE_INTERRUPTED",
      message: recover ? /restored automatically/ : /rm -rf -- .*\.cli-\*/,
    });
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(reopened, recover ? 1 : 0);
    if (recover) {
      assert.equal(readInstalledVersion(f.options.installContext), OLD);
      assert.ok(existsSync(f.shim));
    } else {
      assert.match(f.notices.join(""), /Skipping Agent session reopen/);
    }
    f.assertClean();
  });
}

test("doctor reports retained update artifacts and ignores npm update locks", async (t) => {
  const f = fixture(t);
  const lock = acquireUpdateLock(f.paths.scopeDir, { filename: NPM_UPDATE_LOCK });
  t.after(() => lock.release());
  const report = async () => (await runDoctorChecks({
    stateDir: f.stateDir, config: {}, timeoutMs: 30, installContext: f.options.installContext,
    apiBaseUrl: "http://127.0.0.1:1", suretyBaseUrl: "http://127.0.0.1:1",
  })).checks.find((check) => check.id === "update_staging_health");
  assert.equal((await report()).status, "pass");
  const path = join(f.paths.scopeDir, ".cli-7eldGhyJ");
  mkdirSync(path);
  const check = await report();
  assert.equal(check.status, "warn");
  assert.ok(check.detail.includes(path));
  assert.ok(existsSync(path));
});

test("a second Home releases its state lock and leaves state untouched on prefix contention", async (t) => {
  const f = fixture(t);
  const shared = acquireUpdateLock(f.paths.scopeDir, { filename: NPM_UPDATE_LOCK });
  const before = readFileSync(join(f.stateDir, "update-state.json"));
  try {
    const busy = await installLatestVersion({
      ...f.options, forceCheck: true, automatic: true,
      fetchFn: () => assert.fail("registry must not run before shared lock acquisition"),
    });
    assert.equal(busy.reason, "update_in_progress");
    assert.equal(existsSync(join(f.stateDir, "update.lock")), false);
    assert.deepEqual(readFileSync(join(f.stateDir, "update-state.json")), before);

    const pending = installLatestVersion({
      ...f.options, lockPollIntervalMs: 5,
      spawnFn: (_cmd, args) => {
        f.stage(args);
        const child = complete();
        child.pid = process.pid;
        queueMicrotask(() => {
          for (const lockPath of [join(f.stateDir, "update.lock"), shared.path]) {
            assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).installer_pid, process.pid);
          }
        });
        return child;
      },
    });
    assert.equal(existsSync(join(f.stateDir, "update.lock")), false);
    shared.release();
    assert.equal((await pending).waited_for_active_update, true);
  } finally {
    shared.release();
  }
  f.assertClean();
});

test("an installer with unconfirmed termination retains both locks and its staging directory", async (t) => {
  const f = fixture(t);
  let stageDir;
  await assert.rejects(installLatestVersion({
    ...f.options, installerKillGraceMs: 1, installerForceKillWaitMs: 1,
    spawnFn: (_cmd, args) => {
      stageDir = f.stage(args);
      const child = new EventEmitter();
      child.kill = () => true;
      queueMicrotask(() => f.signalTarget.emit("SIGTERM"));
      return child;
    },
  }), { code: "UPDATE_INTERRUPTED", keep_update_lock: true });
  assert.ok(existsSync(join(f.stateDir, "update.lock")));
  assert.ok(existsSync(join(f.paths.scopeDir, NPM_UPDATE_LOCK)));
  assert.ok(existsSync(stageDir));
});

test("signal during Windows stop cancels swap and restores old service and Agents", async (t) => {
  const f = fixture(t, "win32");
  const steps = [];
  await assert.rejects(installLatestVersion({
    ...f.options, fetchFn: f.activity(() => true), force: true, serviceInstalledFn: () => true,
    spawnFn(command, args) {
      if (command === "npm") {
        steps.push("stage");
        f.stage(args);
      } else {
        steps.push(args[2]);
        if (args[2] === "stop") queueMicrotask(() => f.signalTarget.emit("SIGTERM"));
      }
      return complete();
    },
    async forceStopActivityFn() {
      steps.push("forceStop");
      return { stopped_agents: [{ session_id: "agent-1" }] };
    },
    async reopenActivityFn() { steps.push("reopen"); },
  }), { code: "UPDATE_INTERRUPTED", signal: "SIGTERM" });
  assert.deepEqual(steps, ["stage", "forceStop", "stop", "start", "reopen"]);
  assert.equal(readInstalledVersion(f.options.installContext), OLD);
  assert.equal(readUpdateState(f.stateDir).last_result, "interrupted");
  f.assertClean();
});

test("first signal leaves service refresh running after swap", async (t) => {
  const f = fixture(t, "win32");
  const steps = [];
  const result = await installLatestVersion({
    ...f.options, fetchFn: f.activity(() => true), force: true, serviceInstalledFn: () => true,
    spawnFn(command, args) {
      if (command === "npm") {
        f.stage(args);
      } else {
        steps.push(args[2]);
        if (args[2] === "refresh") {
          assert.equal(readInstalledVersion(f.options.installContext), NEXT);
          queueMicrotask(() => f.signalTarget.emit("SIGINT"));
          const child = complete();
          child.kill = () => assert.fail("first signal must not kill refresh");
          return child;
        }
      }
      return complete();
    },
    async forceStopActivityFn() { return { stopped_agents: [] }; },
    async reopenActivityFn() { steps.push("reopen"); return {}; },
  });
  assert.deepEqual(steps, ["stop", "refresh", "reopen"]);
  assert.equal(result.interrupted_after_swap, "SIGINT");
  assert.equal(readUpdateState(f.stateDir).last_result, "updated");
  f.assertClean();
});

test("the second signal terminates a hung service command and releases both locks", async (t) => {
  const f = fixture(t, "win32");
  const steps = [];
  await assert.rejects(installLatestVersion({
    ...f.options, serviceInstalledFn: () => true,
    spawnFn(command, args) {
      if (command === "npm") {
        f.stage(args);
      } else if (args[2] === "refresh") {
        const child = hanging();
        const kill = child.kill;
        child.kill = (signal) => { steps.push(signal); return kill(signal); };
        queueMicrotask(() => {
          f.signalTarget.emit("SIGINT");
          assert.deepEqual(steps, []);
          f.signalTarget.emit("SIGINT");
        });
        return child;
      }
      return complete();
    },
  }), { code: "UPDATE_INTERRUPTED" });
  assert.deepEqual(steps, ["SIGTERM"]);
  assert.equal(readInstalledVersion(f.options.installContext), NEXT);
  const state = readUpdateState(f.stateDir);
  assert.equal(state.last_result, "interrupted");
  assert.equal(state.installed_version, NEXT);
  assert.match(state.service_restart_error, /interrupted/i);
  f.assertClean();
});

test("Windows retired .cmd/.ps1 shims are detected by doctor, cleaned up, and restored on legacy interrupt", async (t) => {
  const f = fixture(t, "win32", { legacy: true });
  const retiredCmd = join(f.paths.binDir, ".originrouter.cmd-7eldGhyJ");
  const retiredPs1 = join(f.paths.binDir, ".or.ps1-7eldGhyJ");
  writeFileSync(retiredCmd, "retired cmd shim");
  writeFileSync(retiredPs1, "retired ps1 shim");

  const report = (await runDoctorChecks({
    stateDir: f.stateDir, config: {}, timeoutMs: 30, installContext: f.options.installContext,
    apiBaseUrl: "http://127.0.0.1:1", suretyBaseUrl: "http://127.0.0.1:1",
  })).checks.find((check) => check.id === "update_staging_health");
  assert.equal(report.status, "warn");
  assert.ok(report.detail.includes(retiredCmd));
  assert.ok(report.detail.includes(retiredPs1));

  // If originrouter.cmd is missing while live cli is intact, cleanup restores the retired .cmd shim
  // and removes stale retired shims whose live counterparts already exist.
  rmSync(f.shim + ".cmd", { force: true });
  writeFileSync(join(f.paths.binDir, "or.ps1"), "live ps1 shim");
  const cleaned = cleanupStaleNpmUpdateDirs(f.paths.scopeDir, {
    binDir: f.paths.binDir, currentPlatform: "win32",
  });
  assert.equal(cleaned.restored, true);
  assert.equal(readFileSync(f.shim + ".cmd", "utf8"), "retired cmd shim");
  assert.equal(existsSync(retiredCmd), false);
  assert.equal(existsSync(retiredPs1), false);

  // Legacy Windows recovery hint uses npm.cmd (safe under Restricted PowerShell ExecutionPolicy).
  await assert.rejects(installLatestVersion({
    ...f.options, installerKillGraceMs: 5, installerForceKillWaitMs: 20,
    spawnFn() {
      rmSync(join(f.live, ENTRY), { force: true });
      queueMicrotask(() => {
        f.signalTarget.emit("SIGINT");
        f.signalTarget.emit("SIGINT");
      });
      return hanging();
    },
  }), {
    code: "UPDATE_INTERRUPTED",
    message: /npm\.cmd install --global/,
  });
  f.assertClean();
});
