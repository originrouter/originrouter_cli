import assert from "node:assert/strict";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import {
  assertNoRunningDaemon,
  assertNotRunningUnderSudo,
  checkLinuxSystemdLinger,
  buildLaunchdPlist,
  buildProtectedTaskElevationCommand,
  buildServiceEnvironmentPath,
  buildSystemdUnit,
  buildWindowsTaskXml,
  buildWindowsStopCommand,
  buildWindowsElevationCommand,
  daemonServiceAction,
  isServiceStoppedByUser,
  isSupervisedDaemonProcess,
  refreshService,
  runSchtasks,
  windowsServiceTaskMatches,
  serviceUserStoppedMarkerPath,
  waitForLocalApiReady,
  waitForLaunchdUnloaded,
  waitForRelayOnlineStatus,
  warnIfLocalApiPortMoved,
} from "../src/commands/service.js";
import { DAEMON_RESTART_EXIT_CODE, liveDaemonPid } from "../src/daemon/daemonPrimitives.js";

import { ensureSafeDaemonWorkingDirectory } from "../src/daemon/daemon.js";

const common = {
  nodePath: "/usr/local/bin/node",
  cliPath: "/opt/originrouter/bin/originrouter.js",
  stdoutPath: "/tmp/originrouter.out.log",
  stderrPath: "/tmp/originrouter.err.log",
  environmentPath: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
};

{
  const value = buildServiceEnvironmentPath({
    nodePath: "/opt/custom-node/bin/node",
    cliPath: "/opt/originrouter/bin/originrouter.js",
    inheritedPath: "/custom/bin:/usr/bin:/custom/bin",
    currentPlatform: "darwin",
  });
  const entries = value.split(":");
  assert.equal(entries[0], "/opt/custom-node/bin");
  assert.equal(entries[1], "/opt/originrouter/bin");
  assert.equal(entries.filter((item) => item === "/custom/bin").length, 1);
  assert.ok(entries.includes("/usr/local/bin"));
  assert.ok(entries.includes("/opt/homebrew/bin"));
}

{
  const value = buildServiceEnvironmentPath({
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@originrouter\\cli\\bin\\originrouter.js",
    inheritedPath: "C:\\custom;C:\\Windows\\System32;c:\\CUSTOM",
    currentPlatform: "win32",
    env: {
      APPDATA: "C:\\Users\\me\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
      USERPROFILE: "C:\\Users\\me",
    },
  });
  const entries = value.split(";");
  assert.equal(entries[0], "C:\\Program Files\\nodejs");
  assert.equal(entries[1], "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@originrouter\\cli\\bin");
  assert.equal(entries.filter((item) => item === "C:\\custom").length, 1);
  assert.ok(entries.includes("C:\\Windows\\System32"));
  assert.ok(!entries.includes("c:\\CUSTOM"));
  assert.ok(entries.includes("C:\\Users\\me\\AppData\\Roaming\\npm"));
  assert.ok(entries.includes("C:\\Users\\me\\AppData\\Local\\agy\\bin"));
  assert.ok(entries.includes("C:\\Users\\me\\.local\\bin"));
}

{
  const plist = buildLaunchdPlist(common);
  assert.match(plist, /<string>com\.originrouter\.daemon<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(plist, /<key>EnvironmentVariables<\/key>/);
  assert.match(plist, /<key>PATH<\/key>\s*<string>\/usr\/local\/bin:/);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  assert.match(plist, /<string>daemon<\/string>/);
}

{
  const unit = buildSystemdUnit(common);
  assert.match(unit, /ExecStart="\/usr\/local\/bin\/node" "\/opt\/originrouter\/bin\/originrouter\.js" daemon/);
  assert.match(unit, /Environment="PATH=\/usr\/local\/bin:/);
  // systemd does not parse quotes on WorkingDirectory=; a quoted value is read
  // literally and rejected as "path is not absolute". The value is os.homedir(),
  // which may be a Unix path (/home/...) or a Windows drive path (C:\Users\...)
  // depending on the CI runner — both are valid absolute paths to systemd.
  assert.doesNotMatch(unit, /WorkingDirectory="/);
  assert.match(unit, /Restart=always/);
  assert.match(unit, /RestartSec=5/);
  assert.match(unit, /WantedBy=default\.target/);
}

{
  const task = buildWindowsTaskXml({
    ...common,
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\originrouter-cli\\bin\\originrouter.js",
    stateDir: "C:\\Users\\me\\.originrouter",
    launcherPath: "C:\\or\\launch.js",
    workingDirectory: "C:\\Users\\O'Brien & Me",
    targetUser: "CEDRIC\\Cedric0916",
  });
  assert.match(task, /<LogonTrigger>/);
  assert.match(task, /<RestartOnFailure>/);
  assert.match(task, /<Count>3<\/Count>/);
  // Task Scheduler rejects sub-minute RestartOnFailure intervals (schtasks
  // reports "(35,25): Interval:PT30S" as out of range); PT1M is the minimum.
  assert.match(task, /<Interval>PT1M<\/Interval>/);
  assert.doesNotMatch(task, /<Interval>PT0?S<\/Interval>/);
  assert.doesNotMatch(task, /<Interval>PT\d+S<\/Interval>/);
  assert.match(task, /wscript\.exe<\/Command>/);
  const args = task.match(/<Arguments>([^<]+)<\/Arguments>/)[1];
  assert.ok(args.startsWith("//B //NoLogo //E:JScript &quot;C:\\or\\launch.js&quot; --node &quot;"));
  assert.match(args, / --cli &quot;[^&]+&quot; --home &quot;C:\\Users\\me\\\.originrouter&quot;$/);
  assert.doesNotMatch(args, /encoded-command|powershell/i);
  assert.ok(task.includes("<WorkingDirectory>C:\\Users\\O&apos;Brien &amp; Me</WorkingDirectory>"));
  assert.ok(task.includes("<UserId>CEDRIC\\Cedric0916</UserId>"));

  const stop = buildWindowsStopCommand({ cliPath: "C:\\or\\launcher.cjs", stateDir: "C:\\or\\state" });
  assert.ok(stop.includes("daemon(?:-supervisor)?"));
  assert.ok(stop.includes("Sort-Object"));
  assert.ok(stop.includes("--originrouter-service-home\\s+"));

}

{
  const command = buildWindowsElevationCommand({
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "C:\\Users\\O'Brien\\Origin Router\\originrouter.js",
    stateDir: "C:\\Users\\O'Brien\\Origin Router\\.originrouter",
    targetUser: "CEDRIC\\O'Brien Test",
  });
  assert.match(command, /-FilePath 'C:\\Program Files\\nodejs\\node.exe'/);
  assert.match(command, /-ArgumentList '"C:\\Users\\O''Brien\\Origin Router\\originrouter.js" service install --originrouter-elevated --originrouter-service-home /);
  assert.ok(command.includes('--originrouter-service-home "C:\\Users\\O\'\'Brien\\Origin Router\\.originrouter"'));
  assert.ok(command.includes('--originrouter-target-user "CEDRIC\\O\'\'Brien Test"'));
  assert.match(command, /-Wait -PassThru; exit \$p.ExitCode/);
  const uninstall = buildWindowsElevationCommand({
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "C:\\Users\\O'Brien\\Origin Router\\originrouter.js",
    action: "uninstall",
  });
  assert.match(uninstall, /service uninstall --originrouter-elevated/);
  assert.throws(() => buildWindowsElevationCommand({ nodePath: "node", cliPath: "cli", action: "stop" }), /unsupported/);
}

{
  const requests = [];
  let tokenReads = 0;
  const url = await waitForLocalApiReady({
    timeoutMs: 1_000,
    readState: () => ({
      localApiPort: 7437,
      localApiBindAddress: "127.0.0.1",
    }),
    readToken: () => {
      tokenReads += 1;
      return tokenReads === 1 ? null : "test-token";
    },
    fetchFn: async (requestUrl, options) => {
      requests.push({ requestUrl, options });
      return { ok: requests.length === 2, json: async () => ({ daemon: { pid: 1234 } }) };
    },
    sleep: async () => {},
  });

  assert.equal(url, "http://127.0.0.1:7437");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].options.headers, {});
  assert.deepEqual(requests[1].options.headers, {
    Authorization: "Bearer test-token",
  });
}

{
  let attempts = 0;
  const ready = await waitForLocalApiReady({
    timeoutMs: 1000,
    readState: () => ({ pid: 1234, localApiPort: 7437 }),
    readToken: () => "test-token",
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ daemon: { pid: ++attempts === 1 ? 9999 : 1234 } }),
    }),
    sleep: async () => {},
  });
  assert.equal(ready, "http://127.0.0.1:7437");
  assert.equal(attempts, 2, "a stale daemon must not satisfy readiness");
}

{
  let checks = 0;
  let sleeps = 0;
  await waitForLaunchdUnloaded({
    timeoutMs: 1_000,
    isLoaded: () => {
      checks += 1;
      return checks < 3;
    },
    sleep: async () => {
      sleeps += 1;
    },
  });

  assert.equal(checks, 3);
  assert.equal(sleeps, 2);
}

{
  const startedAt = Date.now();
  await assert.rejects(waitForLocalApiReady({
    timeoutMs: 40,
    readState: () => ({ localApiPort: 7437 }),
    readToken: () => "test-token",
    fetchFn: async (_url, { signal }) => new Promise((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Test hung without abort")), 1_000);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    }),
  }), /not ready within 40ms/);
  assert.ok(Date.now() - startedAt < 500, "a stalled HTTP request must respect the readiness deadline");
}

// `originrouter daemon stop|restart|status` must reach the service manager.
// Left as plain `startDaemon` they start a second, unmanaged instance that
// cannot bind the port, drifts to the next one and hangs — which reads as a
// successful restart while the real daemon keeps running the old code.
{
  assert.equal(daemonServiceAction(["restart"]), "restart");
  assert.equal(daemonServiceAction(["stop"]), "stop");
  assert.equal(daemonServiceAction(["status"]), "status");
  assert.equal(daemonServiceAction(["restart", "--dry-run"]), "restart");
  assert.equal(daemonServiceAction(["--dry-run", "stop"]), "stop");

  // `daemon start` selects nothing on its own — a bare `daemon` already starts
  // one in the foreground — so it routes to the supervisor and means what
  // `service start` means everywhere else.
  assert.equal(daemonServiceAction(["start"]), "start");
  assert.equal(daemonServiceAction(["start", "--dry-run"]), "start");

  // A bare `originrouter daemon` still starts a foreground daemon, and daemon
  // flags that merely resemble verbs must not be hijacked.
  assert.equal(daemonServiceAction([]), null);
  assert.equal(daemonServiceAction(["--relay", "https://example.test"]), null);
  assert.equal(daemonServiceAction(["--executor", "pty"]), null);
}

// A foreground `daemon` beside a running one is the trap the delegation above
// exists to avoid — it cannot bind the port, drifts, and rewrites pairing state.
// The guard keys on the recorded daemon being alive, never on a service merely
// being installed: the supervisor may be between restarts, and refusing then
// would leave the machine waiting on launchd instead of starting.
{
  const dead = { pid: 999_999 };
  const stale = () => { const error = new Error("kill ESRCH"); error.code = "ESRCH"; throw error; };

  // No recorded daemon, or one that is gone: a start is legitimate.
  assert.doesNotThrow(() => assertNoRunningDaemon({ state: null, isAlive: liveDaemonPid }));
  assert.doesNotThrow(() => assertNoRunningDaemon({ state: {}, isAlive: liveDaemonPid }));
  assert.doesNotThrow(() => assertNoRunningDaemon({ state: { pid: 0 }, isAlive: liveDaemonPid }));
  assert.doesNotThrow(() => assertNoRunningDaemon({ state: { pid: "nope" }, isAlive: liveDaemonPid }));
  assert.doesNotThrow(
    () => assertNoRunningDaemon({ state: dead, isAlive: (_s, kill) => liveDaemonPid(_s, kill) }),
    "a stale record must not block a foreground start",
  );

  // A live daemon: refuse, and name the pid so the message is actionable.
  assert.throws(
    () => assertNoRunningDaemon({ state: { pid: 1234 }, isAlive: () => 1234 }),
    /already running \(pid 1234\)/,
  );
}

// `liveDaemonPid` probes with signal 0 so it never disturbs the daemon the
// service manager owns — a stray signal would stop it.
{
  const calls = [];
  const probe = (pid, signal) => {
    calls.push([pid, signal]);
    const error = new Error("ESRCH");
    error.code = "ESRCH";
    throw error;
  };

  assert.equal(liveDaemonPid({ pid: 4321 }, probe), null);
  assert.deepEqual(calls, [[4321, 0]], "must probe with signal 0, not a real signal");

  // EPERM means the process exists under another user; that still counts.
  const eperm = () => { const error = new Error("EPERM"); error.code = "EPERM"; throw error; };
  assert.equal(liveDaemonPid({ pid: 4321 }, eperm), 4321);

  assert.equal(liveDaemonPid(null, probe), null);
  assert.equal(liveDaemonPid({}, probe), null);
  assert.equal(liveDaemonPid({ pid: -1 }, probe), null);
}

// A port that moved must be reported by the command the user ran. The daemon
// writes the same warning into its own log, but under a service manager that log
// is the only place it would exist — the process is detached and the terminal is
// gone — so a shift has to surface here instead.
{
  const captured = [];
  const originalWarn = console.warn;
  console.warn = (...args) => captured.push(args.join(" "));
  try {
    // No shift: silent. A correct restart must not cry wolf.
    warnIfLocalApiPortMoved(7437, "http://127.0.0.1:7437");

    // Unparseable inputs must not produce a bogus warning either.
    warnIfLocalApiPortMoved(null, "http://127.0.0.1:7437");
    warnIfLocalApiPortMoved(7437, null);
    warnIfLocalApiPortMoved(undefined, undefined);

    assert.equal(captured.length, 0, "a normal start warns about nothing");

    // A shift: exactly one message, naming both ports and the pinning command.
    warnIfLocalApiPortMoved(7438, "http://127.0.0.1:7437");
    assert.equal(captured.length, 1);
    const message = captured[0];
    assert.match(message, /port 7438 was in use/);
    assert.match(message, /daemon is on 7437/);
    assert.match(message, /originrouter local api set-port/);
  } finally {
    console.warn = originalWarn;
  }
}

// waitForRelayOnlineStatus polls /local/status until relay.connected turns true
// (or authState is disabled / deadline expires).
{
  let pollCount = 0;
  const connected = await waitForRelayOnlineStatus({
    timeoutMs: 1_000,
    pollIntervalMs: 1,
    readState: () => ({ localApiPort: 7437, localApiBindAddress: "127.0.0.1" }),
    readToken: () => "relay-probe-token",
    fetchFn: async () => {
      pollCount += 1;
      return {
        ok: true,
        json: async () => ({
          relay: {
            connected: pollCount >= 2,
            authState: "on",
            authError: null,
          },
        }),
      };
    },
    sleep: async () => {},
  });
  assert.equal(connected.reachable, true);
  assert.equal(connected.connected, true);
  assert.equal(pollCount, 2);

  let disabledPolls = 0;
  const disabled = await waitForRelayOnlineStatus({
    timeoutMs: 1_000,
    pollIntervalMs: 1,
    readState: () => ({ localApiPort: 7437, localApiBindAddress: "127.0.0.1" }),
    readToken: () => "relay-probe-token",
    fetchFn: async () => {
      disabledPolls += 1;
      return {
        ok: true,
        json: async () => ({ relay: { connected: false, authState: "disabled", authError: null } }),
      };
    },
    sleep: async () => {},
  });
  assert.equal(disabled.connected, false);
  assert.equal(disabled.authState, "disabled");
  assert.equal(disabledPolls, 1, "local-only mode must stop polling immediately");
}

// Explicit user-stop marker helpers reflect presence of service-stopped-by-user.
{
  const tmpState = mkdtempSync(join(tmpdir(), "originrouter-stop-marker-"));
  try {
    assert.equal(isServiceStoppedByUser(tmpState), false);
    writeFileSync(serviceUserStoppedMarkerPath(tmpState), "2026-12-03T00:00:00Z\n");
    assert.equal(isServiceStoppedByUser(tmpState), true);
  } finally {
    rmSync(tmpState, { recursive: true, force: true });
  }
}

console.log("service command tests ok");

{
  const customOriginRouterHome = "/tmp/Origin & Router";
  assert.match(buildLaunchdPlist({ ...common, customOriginRouterHome }), /<key>ORIGINROUTER_HOME<\/key>\s*<string>\/tmp\/Origin &amp; Router<\/string>/);
  assert.ok(buildSystemdUnit({ ...common, customOriginRouterHome }).includes('Environment="ORIGINROUTER_HOME=/tmp/Origin & Router"'));
  for (const build of [buildLaunchdPlist, buildSystemdUnit]) {
    assert.doesNotMatch(build({ ...common, customOriginRouterHome: null }), /ORIGINROUTER_HOME/);
  }
}

{
  const changes = [];
  const home = "C:\\Users\\Alice";
  const options = { currentPlatform: "win32", chdir: (path) => changes.push(path), home, env: {} };
  const systemDirectory = "C:\\WINDOWS\\System32";
  assert.deepEqual(ensureSafeDaemonWorkingDirectory({ ...options, cwd: () => systemDirectory }), {
    changed: true, from: systemDirectory, to: home,
  });
  assert.deepEqual(ensureSafeDaemonWorkingDirectory({ ...options, cwd: () => "C:\\projects\\demo" }), { changed: false });
  assert.deepEqual(changes, [home]);
}

{
  const options = { getuid: () => 0, env: { SUDO_USER: "alice" }, command: "service status" };
  for (const currentPlatform of ["darwin", "linux"]) {
    assert.throws(() => assertNotRunningUnderSudo({ ...options, currentPlatform }), /  originrouter service status[\s\S]+  sudo chown -R alice ~\/\.originrouter/);
  }
  assert.doesNotThrow(() => assertNotRunningUnderSudo({ ...options, currentPlatform: "linux", env: {} }));
  assert.doesNotThrow(() => assertNotRunningUnderSudo({ ...options, currentPlatform: "win32" }));
}

{
  const options = { currentPlatform: "linux", username: "alice" };
  for (const [output, enabled] of [["yes\n", true], [" no ", false], ["", null]]) {
    assert.deepEqual(checkLinuxSystemdLinger({ ...options, runCommand: (command, args) => {
      assert.equal(command, "loginctl");
      assert.deepEqual(args, ["show-user", "alice", "-p", "Linger", "--value"]);
      return output;
    } }), { applicable: true, enabled, username: "alice" });
  }
  assert.deepEqual(checkLinuxSystemdLinger({ ...options, runCommand: () => { throw new Error("missing"); } }), {
    applicable: true, enabled: null, username: "alice",
  });
  assert.deepEqual(checkLinuxSystemdLinger({ ...options, currentPlatform: "darwin" }), { applicable: false, enabled: true });
}

for (const [state, fetchFn, failure] of [
  [null, null, /Daemon state file was not written yet\./],
  [{ localApiPort: 7437 }, async () => ({ ok: false, status: 503 }), /Local API returned HTTP 503\./],
  [{ localApiPort: 7437, pid: 123 }, async () => ({ ok: true, json: async () => ({ daemon: { pid: 456 } }) }), /missing or mismatched daemon PID/],
  [{ localApiPort: 7437 }, async () => { throw new Error("unreachable", { cause: { code: "ECONNREFUSED" } }); }, /request failed \(ECONNREFUSED\)/],
]) {
  await assert.rejects(waitForLocalApiReady({
    timeoutMs: 20,
    readState: () => state,
    readToken: () => null,
    fetchFn,
  }), failure);
}

{
  const root = mkdtempSync(join(tmpdir(), "originrouter-protected-task-"));
  try {
    const path = join(root, "task.xml");
    const xml = Buffer.from("<Task><UserId>DOM\\中文 &amp; O'Brien</UserId></Task>", "utf16le");
    writeFileSync(path, xml);
    const elevation = buildProtectedTaskElevationCommand("install", path);
    const encoded = elevation.match(/-EncodedCommand ([A-Za-z0-9+/=]+)/)[1];
    const script = Buffer.from(encoded, "base64").toString("utf16le");
    const payload = script.match(/FromBase64String\('([^']+)'\)/)[1];
    assert.deepEqual(gunzipSync(Buffer.from(payload, "base64")), xml);
    assert.match(script, /schtasks\.exe'\) \/Create \/TN 'OriginRouterDaemon' \/XML \$file \/F/);
    assert.ok(!script.includes(path));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

{
  const signals = { serviceInstalled: () => true, serviceStoppedByUser: () => false, stdinIsTTY: true, stdoutIsTTY: true };
  assert.equal(isSupervisedDaemonProcess(".", {}, signals), false);
  assert.equal(isSupervisedDaemonProcess(".", { ORIGINROUTER_SUPERVISED: "1" }, signals), true);
  assert.equal(isSupervisedDaemonProcess(".", { XPC_SERVICE_NAME: "com.originrouter.daemon" }, { ...signals, currentPlatform: "darwin" }), true);
  assert.equal(isSupervisedDaemonProcess(".", { INVOCATION_ID: "systemd" }, { ...signals, currentPlatform: "linux" }), true);
  assert.equal(isSupervisedDaemonProcess(".", {}, { ...signals, stdinIsTTY: false, stdoutIsTTY: false }), true);
  assert.equal(isSupervisedDaemonProcess(".", { ORIGINROUTER_SUPERVISED: "1" }, { ...signals, serviceStoppedByUser: () => true }), false);
}

{
  const root = mkdtempSync(join(tmpdir(), "originrouter-refresh-"));
  try {
    const configPath = join(root, "originrouter-task.xml");
    const body = buildWindowsTaskXml(common);
    writeFileSync(configPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, "utf16le")]));
    const windowsConfig = { paths: { configPath }, body };
    const calls = [];
    const runCommand = (command, args) => {
      assert.equal(command, "powershell.exe");
      const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
      assert.match(script, /Schedule\.Service/);
      for (const field of ["Command", "Arguments", "WorkingDirectory"]) {
        assert.ok(script.includes(".Exec." + field + " -cne "));
      }
    };
    const options = {
      currentPlatform: "win32", configForPlatform: () => windowsConfig,
      matchesTask: (config) => windowsServiceTaskMatches(config, { runCommand }),
      install: () => assert.fail("An identical scheduled task must not be registered again"),
      restart: () => calls.push("restart"),
      stop: (options) => calls.push(options),
    };
    await refreshService({ ...options, start: true });
    await refreshService(options);
    assert.deepEqual(calls, ["restart", { dryRun: false, recordUserStop: false }]);
    assert.equal(windowsServiceTaskMatches({ ...windowsConfig, body: body + "\n" }, {
      runCommand: () => assert.fail("Mismatched XML does not need a COM query"),
    }), false);
    assert.equal(windowsServiceTaskMatches(windowsConfig, {
      runCommand() { throw new Error("registered action changed"); },
    }), false);
    const denied = () => { throw Object.assign(new Error("Access is denied."), { status: 1 }); };
    assert.throws(() => runSchtasks(["/Create"], {
      env: { ORIGINROUTER_NON_INTERACTIVE_SERVICE: "1" },
      exec: denied, elevate: () => assert.fail("Background service refresh must never elevate"),
    }), /elevated PowerShell/);
    const attempted = [];
    await assert.rejects(refreshService({
      ...options, start: true, env: { ORIGINROUTER_NON_INTERACTIVE_SERVICE: "1" },
      matchesTask: () => false,
      install() { attempted.push("install"); denied(); },
      startServiceFn() { attempted.push("restore previous registration"); },
    }), /Access is denied/);
    assert.deepEqual(attempted, ["install", "restore previous registration"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
