import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { readCodingAuth, writeCodingAuth } from "../src/persistence/codingAuth.js";
import { ensureDeviceE2eeIdentity, readDeviceE2eeIdentity } from "../src/crypto/deviceE2eeIdentity.js";
import { dpopThumbprint } from "../src/crypto/dpopIdentity.js";
import {
  formatLoginServiceHint,
  formatRelayOnlineSummary,
  reconcileServiceAfterLogin,
} from "../src/commands/auth.js";
import { makeOAuthCredential } from "./support/oauthCredential.js";
import { persistOAuthCredential } from '../src/auth/originrouterLogin.js';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const bin = resolve(repo, "bin", "originrouter.js");

function runCli(home, args, env = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: repo,
      env: { ...process.env, ...env, ORIGINROUTER_HOME: home, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}

test("formatLoginServiceHint guides users to start the daemon when offline", () => {
  assert.equal(
    formatLoginServiceHint({ serviceInstalled: true, daemonPid: 12345 }),
    null,
  );
  assert.match(
    formatLoginServiceHint({ serviceInstalled: false, daemonPid: null }),
    /originrouter setup/,
  );
  assert.match(
    formatLoginServiceHint({ serviceInstalled: true, daemonPid: null }),
    /originrouter service start/,
  );
});

test("reconcileServiceAfterLogin restarts installed service on fresh login and reports cloud status", async () => {
  const calls = [];
  const logs = [];
  const result = await reconcileServiceAfterLogin({
    alreadySignedIn: false,
    skipService: false,
    isInteractive: true,
    isServiceInstalledFn: () => true,
    daemonPidFn: () => 5555,
    restartServiceFn: async () => { calls.push("restart"); },
    startServiceFn: async () => { calls.push("start"); },
    installServiceFn: () => { calls.push("install"); },
    waitForRelayStatusFn: async () => ({ reachable: true, connected: true, authState: "on", authError: null }),
    log: (line) => logs.push(line),
  });
  assert.equal(result.action, "restarted");
  assert.deepEqual(calls, ["restart"]);
  assert.ok(logs.some((line) => /online — visible in the OriginRouter App/.test(line)));
});

test("reconcileServiceAfterLogin handles already-signed-in running vs stopped service", async () => {
  const calls = [];
  const running = await reconcileServiceAfterLogin({
    alreadySignedIn: true,
    skipService: false,
    isServiceInstalledFn: () => true,
    daemonPidFn: () => 1234,
    startServiceFn: async () => { calls.push("start"); },
    restartServiceFn: async () => { calls.push("restart"); },
  });
  assert.equal(running.action, "already_running");
  assert.deepEqual(calls, []);

  const logs = [];
  const stopped = await reconcileServiceAfterLogin({
    alreadySignedIn: true,
    skipService: false,
    isServiceInstalledFn: () => true,
    daemonPidFn: () => null,
    startServiceFn: async () => { calls.push("start"); },
    restartServiceFn: async () => { calls.push("restart"); },
    waitForRelayStatusFn: async () => ({ reachable: true, connected: true, authState: "on", authError: null }),
    log: (line) => logs.push(line),
  });
  assert.equal(stopped.action, "started");
  assert.deepEqual(calls, ["start"]);
  assert.ok(logs.some((line) => /online/.test(line)));
});

test("reconcileServiceAfterLogin auto-installs on interactive TTY when service missing, skips on non-TTY", async () => {
  const interactiveCalls = [];
  const interactiveLogs = [];
  const interactive = await reconcileServiceAfterLogin({
    alreadySignedIn: false,
    registeredTrustStatus: "pending",
    skipService: false,
    isInteractive: true,
    isServiceInstalledFn: () => false,
    daemonPidFn: () => null,
    installServiceFn: () => { interactiveCalls.push("install"); },
    startServiceFn: async () => { interactiveCalls.push("start"); },
    waitForRelayStatusFn: async () => ({ reachable: true, connected: false, authState: "on", authError: null }),
    log: (line) => interactiveLogs.push(line),
  });
  assert.equal(interactive.action, "installed_and_started");
  assert.deepEqual(interactiveCalls, ["install", "start"]);
  assert.ok(interactiveLogs.some((line) => /waiting for device approval .*finish encryption setup/.test(line)));

  const nonTtyCalls = [];
  const nonTtyLogs = [];
  const nonTty = await reconcileServiceAfterLogin({
    alreadySignedIn: false,
    skipService: false,
    isInteractive: false,
    isServiceInstalledFn: () => false,
    daemonPidFn: () => null,
    installServiceFn: () => { nonTtyCalls.push("install"); },
    startServiceFn: async () => { nonTtyCalls.push("start"); },
    log: (line) => nonTtyLogs.push(line),
  });
  assert.equal(nonTty.action, "hint");
  assert.deepEqual(nonTtyCalls, []);
  assert.ok(nonTtyLogs.some((line) => /originrouter setup/.test(line)));
});

test("reconcileServiceAfterLogin degrades gracefully on service errors and formats relay states", async () => {
  const logs = [];
  const failed = await reconcileServiceAfterLogin({
    alreadySignedIn: false,
    skipService: false,
    isInteractive: true,
    isServiceInstalledFn: () => true,
    daemonPidFn: () => null,
    restartServiceFn: async () => { throw new Error("Access is denied"); },
    log: (line) => logs.push(line),
  });
  assert.equal(failed.action, "failed");
  assert.ok(logs.some((line) => /Access is denied/.test(line)));
  assert.ok(logs.some((line) => /originrouter service restart/.test(line)));

  assert.match(formatRelayOnlineSummary({ connected: false, authState: "disabled" }), /local-only/);
  assert.match(formatRelayOnlineSummary({ connected: false, authError: "network_down" }), /network_down/);
});

test("reconcileServiceAfterLogin never touches host launchd/systemd when using a custom stateDir", async () => {
  const calls = [];
  const res = await reconcileServiceAfterLogin({
    stateDir: "/tmp/custom-originrouter-home",
    defaultStateDir: "/Users/example/.originrouter",
    currentPlatform: "darwin",
    alreadySignedIn: false,
    skipService: false,
    isInteractive: true,
    isServiceInstalledFn: () => true,
    restartServiceFn: async () => { calls.push("restart"); },
    installServiceFn: () => { calls.push("install"); },
  });
  assert.equal(res.action, "custom_state_dir");
  assert.deepEqual(calls, []);
});

test("auth status reports no local OAuth session", async () => {
  const home = mkdtempSync(join(tmpdir(), "originrouter-cli-empty-"));
  try {
    const result = await runCli(home, ["auth", "status"]);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Not logged in\./);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("logout device removal signs with the current account epoch and preserves the installation key", async () => {
  const home = mkdtempSync(join(tmpdir(), "originrouter-cli-device-removal-"));
  const deviceId = "device-logout-test";
  const requests = [];
  let removal = null;
  let keyStatus = 'none';
  let jkt = null;
  const server = http.createServer(async (req, res) => {
    requests.push(req.url);
    res.setHeader("Content-Type", "application/json");
    if (req.url === '/cli/v1/dpop/status') {
      res.end(JSON.stringify({data: {available: true, status: keyStatus, jkt}}));
    } else if (req.url === '/cli/v1/dpop/key') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      jkt = dpopThumbprint(JSON.parse(Buffer.concat(chunks).toString('utf8')).jwk);
      keyStatus = 'pending';
      res.end(JSON.stringify({data: {status: keyStatus, jkt}}));
    } else if (req.url === '/cli/v1/dpop/proof') {
      assert.ok(req.headers.dpop);
      keyStatus = 'active';
      res.end(JSON.stringify({data: {status: keyStatus, jkt}}));
    } else if (req.url === '/cli/v1/dpop/session/activate') {
      assert.ok(req.headers.dpop);
      res.end(JSON.stringify({data: {status: 'active'}}));
    } else if (req.url === "/cli/v1/device-e2ee/status") {
      res.end(JSON.stringify({ data: { policy: { epoch: 9 } } }));
    } else if (req.url === "/cli/v1/device-e2ee/self/remove") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      removal = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.end(JSON.stringify({ data: { identity: { trust_status: "revoked" } } }));
    } else {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "unexpected request" }));
    }
  });
  try {
    writeCodingAuth(home, makeOAuthCredential({ deviceId }));
    writeFileSync(join(home, "device.json"), JSON.stringify({ deviceId, displayName: "Test device" }));
    const identity = ensureDeviceE2eeIdentity(home, { deviceId });
    await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const result = await runCli(home, ["logout", "--remove-device"], {
      ORIGINROUTER_CONTROL_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Signed out and removed this device/);
    assert.deepEqual(requests, [
      '/cli/v1/dpop/status',
      '/cli/v1/dpop/key',
      '/cli/v1/dpop/proof',
      '/cli/v1/dpop/session/activate',
      "/cli/v1/device-e2ee/status",
      "/cli/v1/device-e2ee/self/remove",
    ]);
    assert.equal(removal.account_epoch, 9);
    assert.equal(removal.device_id, deviceId);
    assert.equal(readCodingAuth(home), null);
    assert.equal(readDeviceE2eeIdentity(home).public_identity.key_id, identity.public_identity.key_id);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
    rmSync(home, { recursive: true, force: true });
  }
});

test('a delayed logout cannot clear a newer login in another process', async () => {
  const home = mkdtempSync(join(tmpdir(), 'originrouter-cli-logout-race-'));
  const old = makeOAuthCredential({accountScope:'account-a', sessionId:'or_ses_old'});
  const next = makeOAuthCredential({accountScope:'account-b', sessionId:'or_ses_new', refreshToken:'or_rt_new'});
  let notify;
  let resume;
  const arrived = new Promise((resolve) => { notify = resolve; });
  const gate = new Promise((resolve) => { resume = resolve; });
  let keyStatus = 'none';
  let jkt = null;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/cli/v1/dpop/status') {
      res.end(JSON.stringify({data:{available:true,status:keyStatus,jkt}}));
    } else if (req.url === '/cli/v1/dpop/key') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      jkt = dpopThumbprint(JSON.parse(Buffer.concat(chunks)).jwk);
      keyStatus = 'pending';
      res.end(JSON.stringify({data:{status:keyStatus,jkt}}));
    } else if (req.url === '/cli/v1/dpop/proof') {
      keyStatus = 'active';
      res.end(JSON.stringify({data:{status:keyStatus,jkt}}));
    } else if (req.url === '/cli/v1/dpop/session/activate') {
      res.end(JSON.stringify({data:{status:'active'}}));
    } else if (req.url === '/cli/v1/devices/self/sign-out') {
      notify();
      await gate;
      res.end(JSON.stringify({data:{signed_out:true}}));
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  try {
    writeCodingAuth(home, old);
    ensureDeviceE2eeIdentity(home, {deviceId:old.deviceId, accountScope:old.accountScope});
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const running = runCli(home, ['logout'], {
      ORIGINROUTER_CONTROL_BASE_URL:`http://127.0.0.1:${server.address().port}`,
    });
    let timer;
    try {
      await Promise.race([arrived, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('logout did not arrive')), 5000);
      })]);
    } finally { clearTimeout(timer); }
    await persistOAuthCredential({stateDir:home, credential:next});
    resume();
    const result = await running;
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /newer login remains active/);
    assert.equal(readCodingAuth(home).sessionId, next.sessionId);
  } finally {
    resume();
    await new Promise((resolveClose) => server.close(resolveClose));
    rmSync(home, {recursive:true, force:true});
  }
});

test("auth status displays the OAuth session without printing raw tokens", async () => {
  const home = mkdtempSync(join(tmpdir(), "originrouter-cli-session-"));
  try {
    writeCodingAuth(home, makeOAuthCredential({
      deviceId: "device-stable-cli",
      sessionId: "or_ses_cli_status",
    }));
    const result = await runCli(home, ["auth", "status"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Logged in \(OriginRouter OAuth\)/);
    assert.match(result.stdout, /device-stable-cli/);
    assert.match(result.stdout, /or_ses_cli_status/);
    assert.ok(!result.stdout.includes("or_rt_test_refresh"));
    assert.ok(!result.stdout.includes("or_at_control_test"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("login status is a read-only alias and never starts Agent route setup", async () => {
  const home = mkdtempSync(join(tmpdir(), "originrouter-cli-login-status-"));
  try {
    writeCodingAuth(home, makeOAuthCredential({
      deviceId: "device-login-status",
      sessionId: "or_ses_login_status",
    }));
    const result = await runCli(home, ["login", "status"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Logged in \(OriginRouter OAuth\)/);
    assert.match(result.stdout, /device-login-status/);
    assert.doesNotMatch(result.stdout, /Configure OriginRouter Cloud/);
    assert.doesNotMatch(result.stdout, /Agent routes unchanged/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the first operational CLI command writes bundled Cloud defaults once", async () => {
  const home = mkdtempSync(join(tmpdir(), "originrouter-cli-default-routes-"));
  try {
    const first = await runCli(home, ["route", "list"]);
    assert.equal(first.code, 0, first.stderr);
    const seeded = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    assert.equal(seeded.routes.claude.main.model, "deepseek-v4.1-flash");
    // The Haiku family is the device's cheap model, so it is written as its
    // own slot. The remaining auxiliary families start out inheriting the
    // primary model, so no other auxiliary slot is written at all.
    assert.equal(seeded.routes.claude.haiku.model, "deepseek-v4.1-flash");
    assert.equal(seeded.routes.claude.opus, undefined);
    assert.equal(seeded.routes.codex.main.model, "deepseek-v4.1-flash");

    seeded.routes.codex.main.model = "user-selected-model";
    writeFileSync(join(home, "config.json"), JSON.stringify(seeded));
    const second = await runCli(home, ["status"]);
    assert.equal(second.code, 0, second.stderr);
    const preserved = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    assert.equal(preserved.routes.codex.main.model, "user-selected-model");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("help exposes the current auth surface only", async () => {
  const home = mkdtempSync(join(tmpdir(), "originrouter-cli-help-"));
  try {
    const result = await runCli(home, ["--help"]);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /originrouter login/);
    assert.match(result.stdout, /originrouter logout/);
    assert.match(result.stdout, /originrouter auth status/);
    assert.doesNotMatch(result.stdout, /auth rotate/);
    assert.doesNotMatch(result.stdout, /auth device list/);
    assert.doesNotMatch(result.stdout, /configure-agents/);
    assert.doesNotMatch(result.stdout, /keep-agent-routes/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
