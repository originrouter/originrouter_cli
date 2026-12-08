// Isolated real-process end-to-end test for `originrouter update` and
// `originrouter update --force` (stop + install + daemon restart + auto-reopen).
//
// Everything runs inside a temporary ORIGINROUTER_HOME on ephemeral loopback
// ports with real OS child processes (daemon #1 -> daemon #2, real
// LocalAgentBridgeClient polling agents, real SIGTERM fallback on a stuck
// agent, and real ManagedAgentSupervisor relaunches). Never touches the host's
// ~/.originrouter, global npm prefix, or system service manager.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureApiToken } from "../src/persistence/authToken.js";
import { writeConfig } from "../src/persistence/state.js";
import { handleUpdateCommand } from "../src/commands/update.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = mkdtempSync(join(tmpdir(), "originrouter-update-force-e2e-"));
const stateDir = join(tmpRoot, "home");
const workspaceDir = join(tmpRoot, "workspace");
const pkgDir = join(tmpRoot, "pkg");
const receiptsDir = join(tmpRoot, "receipts");
mkdirSync(stateDir, { recursive: true });
mkdirSync(workspaceDir, { recursive: true });
mkdirSync(pkgDir, { recursive: true });
mkdirSync(receiptsDir, { recursive: true });

const trackedPids = new Set();
const childHandles = [];

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 8_000, intervalMs = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// Fake agent runner invoked both directly (interactive terminal session) and by
// ManagedAgentSupervisor (background managed sessions, including reopened ones).
// Speaks the real LocalAgentBridgeClient HTTP protocol against the running daemon.
const fakeAgentScript = join(tmpRoot, "fake-agent.mjs");
writeFileSync(
  fakeAgentScript,
  `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalAgentBridgeClient } from ${JSON.stringify(join(repoRoot, "src/local/localAgentBridgeClient.js"))};

const argv = process.argv.slice(2);
function flag(name) {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] || "" : "";
}
const command = argv[0] || "claude-sdk";
const agent = command.startsWith("codex") ? "codex" : command.startsWith("agy") ? "agy" : "claude";
const sessionId = flag("--originrouter-session") || ("sess_" + process.pid);
const conversationId = flag("--originrouter-conversation") || sessionId;
const runId = flag("--originrouter-run") || sessionId;
const deviceId = flag("--originrouter-device") || "dev_e2e";
const title = flag("--originrouter-title") || (agent + " e2e session");
const resumeId = flag("--resume");
const nativeSessionId = resumeId || process.env.E2E_NATIVE_ID || ("nat_" + sessionId);
const nativeConfig = argv.includes("--native-config");
const ignoreStop = process.env.E2E_IGNORE_STOP === "1" && !resumeId;
const stateDir = process.env.ORIGINROUTER_HOME;
const receiptsDir = process.env.E2E_RECEIPTS_DIR;
const managed = process.env.ORIGINROUTER_MANAGED_AGENT === "1";

if (receiptsDir) {
  writeFileSync(
    join(receiptsDir, sessionId + ".json"),
    JSON.stringify({ pid: process.pid, argv, agent, sessionId, conversationId, nativeSessionId, resumeId, nativeConfig, managed }),
  );
}

const bridge = new LocalAgentBridgeClient({
  stateDir,
  sessionId,
  onCommand: async (cmd) => {
    if (cmd?.type === "session.stop") {
      if (ignoreStop) return false;
      await bridge.close("stopped");
      process.exit(0);
    }
    return true;
  },
});

await bridge.start({
  sessionId,
  conversationId,
  runId,
  agent,
  runtime: command,
  title,
  deviceId,
  deviceName: "E2EHost",
  cwd: process.cwd(),
  workspaceTrusted: true,
  pid: process.pid,
  nativeSessionId,
  nativeConfig,
  startedBy: managed ? (resumeId ? "app-resume" : "app-remote") : "local-wrapper",
  managed,
});

process.on("SIGTERM", async () => {
  try { await bridge.close("stopped"); } catch {}
  process.exit(0);
});
setInterval(() => {}, 10_000);
`,
);

// Real standalone daemon process running startLocalApi + AgentCatalog +
// ExternalAgentRegistry + ManagedAgentSupervisor in its own OS process.
const daemonScript = join(tmpRoot, "fake-daemon.mjs");
writeFileSync(
  daemonScript,
  `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startLocalApi } from ${JSON.stringify(join(repoRoot, "src/local/localApi.js"))};
import { AgentCatalog } from ${JSON.stringify(join(repoRoot, "src/persistence/agentCatalog.js"))};
import { ExternalAgentRegistry } from ${JSON.stringify(join(repoRoot, "src/local/externalAgentRegistry.js"))};
import { ManagedAgentSupervisor } from ${JSON.stringify(join(repoRoot, "src/daemon/managedAgentSupervisor.js"))};

const stateDir = process.env.ORIGINROUTER_HOME;
const workspaceDir = process.env.E2E_WORKSPACE_DIR;
const binPath = process.env.E2E_AGENT_BIN;
const catalog = new AgentCatalog({ stateDir });
catalog.trustWorkspace(workspaceDir, { deviceId: "dev_e2e" });
const externalAgentRegistry = new ExternalAgentRegistry({ catalog });
const managedAgentSupervisor = new ManagedAgentSupervisor({
  catalog,
  registry: externalAgentRegistry,
  deviceId: "dev_e2e",
  deviceName: "E2EHost",
  relayUrl: "https://relay.example",
  binPath,
});
const server = await startLocalApi({
  port: 0,
  bindAddress: "127.0.0.1",
  stateDir,
  deviceId: "dev_e2e",
  agentCatalog: catalog,
  externalAgentRegistry,
  managedAgentSupervisor,
  sessionManager: {
    sessions: new Map(),
    listSessions: () => [],
    handleEvent: () => {},
  },
  collaborationStore: {
    listRuns: () => [],
    getSnapshot: () => null,
  },
});
writeFileSync(
  join(stateDir, "daemon.state.json"),
  JSON.stringify({
    pid: process.pid,
    localApiPort: server.port,
    localApiBindAddress: "127.0.0.1",
    localApiBaseUrl: "http://127.0.0.1:" + server.port,
    status: "connected",
    updatedAt: new Date().toISOString(),
  }),
);
process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, port: server.port }) + "\\n");

const shutdown = async () => {
  try { await server.close(); } catch {}
  try { catalog.close(); } catch {}
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`,
);

function startTestDaemon() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [daemonScript], {
      env: {
        ...process.env,
        ORIGINROUTER_HOME: stateDir,
        E2E_WORKSPACE_DIR: workspaceDir,
        E2E_AGENT_BIN: fakeAgentScript,
        E2E_RECEIPTS_DIR: receiptsDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    childHandles.push(child);
    if (child.pid) trackedPids.add(child.pid);
    let out = "";
    let err = "";
    child.stderr.on("data", (chunk) => { err += String(chunk); });
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
      const newline = out.indexOf("\n");
      if (newline >= 0) {
        try {
          const info = JSON.parse(out.slice(0, newline));
          resolve({ child, pid: info.pid, port: info.port });
        } catch (parseErr) {
          reject(new Error(`Daemon stdout parse failed: ${out} / ${err}`, { cause: parseErr }));
        }
      }
    });
    child.once("exit", (code) => {
      if (!out.includes("\n")) reject(new Error(`Daemon exited early (${code}): ${err}`));
    });
  });
}

let mockRegistryServer;
try {
  process.env.ORIGINROUTER_HOME = stateDir;
  const token = ensureApiToken(stateDir);
  writeConfig({ deviceId: "dev_e2e" });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@originrouter/cli", version: "0.7.0" }));

  // 1. Start local mock npm registry serving 9.9.9 over real HTTP.
  mockRegistryServer = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ version: "9.9.9" }));
  });
  await new Promise((resolve) => mockRegistryServer.listen(0, "127.0.0.1", resolve));
  const registryPort = mockRegistryServer.address().port;
  process.env.npm_config_registry = `http://127.0.0.1:${registryPort}`;

  // 2. Boot real daemon #1 as its own OS process.
  let currentDaemon = await startTestDaemon();
  const daemon1Pid = currentDaemon.pid;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  const daemonGet = async (path, port = currentDaemon.port) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: authHeaders });
    assert.equal(res.ok, true, `GET ${path} returned ${res.status}`);
    const payload = await res.json();
    return payload?.data || payload;
  };
  const daemonPost = async (path, body, port = currentDaemon.port) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.ok, true, `POST ${path} returned ${res.status}: ${text}`);
    const payload = JSON.parse(text);
    return payload?.data || payload;
  };

  // 3. Launch 3 real OS agent child processes:
  //    A) Background managed Claude (cleanly obeys session.stop)
  //    B) Interactive terminal Codex (local-wrapper, obeys session.stop, NOT auto-reopened)
  //    C) Background managed Claude (IGNORES session.stop -> tests real SIGTERM fallback!)
  const launchA = await daemonPost("/agent/local/launch", {
    launchId: "e2e-launch-a",
    sessionId: "sess_e2e_a",
    conversationId: "conv_e2e_a",
    runId: "run_e2e_a",
    agentType: "claude",
    cwd: workspaceDir,
    title: "Background Idle Task",
    nativeConfig: true,
    startedBy: "app-remote",
  });
  trackedPids.add(launchA.launch.pid);

  const agentErrors = [];
  const captureStderr = (label, child) => {
    child.stderr?.on("data", (chunk) => agentErrors.push(`[${label}] ${String(chunk)}`));
  };

  // Start Agent C directly with ORIGINROUTER_MANAGED_AGENT=1 + E2E_IGNORE_STOP=1
  const stuckChild = spawn(
    process.execPath,
    [
      fakeAgentScript,
      "claude-sdk",
      "--originrouter-session", "sess_e2e_c",
      "--originrouter-conversation", "conv_e2e_c",
      "--originrouter-run", "run_e2e_c",
      "--originrouter-device", "dev_e2e",
      "--originrouter-title", "Stuck Background Task",
      "--native-config",
    ],
    {
      cwd: workspaceDir,
      env: {
        ...process.env,
        ORIGINROUTER_HOME: stateDir,
        ORIGINROUTER_MANAGED_AGENT: "1",
        E2E_IGNORE_STOP: "1",
        E2E_NATIVE_ID: "nat_e2e_c",
        E2E_RECEIPTS_DIR: receiptsDir,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  captureStderr("agent-c", stuckChild);
  childHandles.push(stuckChild);
  trackedPids.add(stuckChild.pid);

  const termChild = spawn(
    process.execPath,
    [
      fakeAgentScript,
      "codex",
      "--originrouter-session", "sess_e2e_b",
      "--originrouter-conversation", "conv_e2e_b",
      "--originrouter-run", "run_e2e_b",
      "--originrouter-device", "dev_e2e",
      "--originrouter-title", "Interactive Codex Tab",
    ],
    {
      cwd: workspaceDir,
      env: {
        ...process.env,
        ORIGINROUTER_HOME: stateDir,
        E2E_NATIVE_ID: "nat_codex_b",
        E2E_RECEIPTS_DIR: receiptsDir,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  captureStderr("agent-b", termChild);
  childHandles.push(termChild);
  trackedPids.add(termChild.pid);

  // Wait until all 3 real child processes have registered via HTTP into daemon #1.
  let lastSessions = [];
  const initialSessions = await waitFor(async () => {
    const data = await daemonGet("/agent/local/sessions");
    lastSessions = data.sessions || [];
    const live = lastSessions.filter((s) => s.status === "running");
    return live.length === 3 ? live : null;
  }, { timeoutMs: 4_000, label: `all 3 real agents to register with daemon #1` }).catch((err) => {
    throw new Error(`${err.message}\nsessions=${JSON.stringify(lastSessions)}\nstderr=${agentErrors.join("")}`);
  });

  const pidA = initialSessions.find((s) => s.session_id === "sess_e2e_a").pid;
  const pidB = initialSessions.find((s) => s.session_id === "sess_e2e_b").pid;
  const pidC = initialSessions.find((s) => s.session_id === "sess_e2e_c").pid;
  assert.ok(isAlive(pidA) && isAlive(pidB) && isAlive(pidC), "all 3 agent OS processes must be alive");

  const installContext = {
    method: "npm",
    command: process.execPath,
    args: [
      "-e",
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(join(pkgDir, "package.json"))}, JSON.stringify({ name: '@originrouter/cli', version: '9.9.9' }));`,
    ],
    command_string: "npm install -g @originrouter/cli@latest",
    writable: true,
    package_root: pkgDir,
    package_json_path: join(pkgDir, "package.json"),
  };

  // 4. First run `or update` WITHOUT `--force`: must pause and list all 3 real agents with real PIDs.
  const deferredLines = [];
  const origLog = console.log;
  console.log = (line) => deferredLines.push(line);
  try {
    const res = await handleUpdateCommand([], {
      stateDir,
      config: {},
      installContext,
      serviceInstalledFn: () => true,
    });
    assert.equal(res.updated, false);
    assert.equal(res.reason, "active_managed_agent");
    assert.equal(res.activity_details.managed_agents.length, 3);
  } finally {
    console.log = origLog;
  }
  const deferredText = deferredLines.join("\n");
  assert.match(deferredText, /Update paused: 3 managed Agent sessions/);
  assert.match(deferredText, new RegExp(`PID ${pidA}`));
  assert.match(deferredText, new RegExp(`PID ${pidB}`));
  assert.match(deferredText, new RegExp(`PID ${pidC}`));
  assert.match(deferredText, /originrouter update --force/);
  assert.doesNotMatch(deferredText, /active_managed_agent/);

  // 5. Now run `or update --force` against the real daemon #1 -> real restart to daemon #2!
  let daemon2Pid = null;
  const forcedLines = [];
  console.log = (line) => forcedLines.push(line);
  try {
    const result = await handleUpdateCommand(["--force"], {
      stateDir,
      config: {},
      installContext,
      serviceInstalledFn: () => true,
      refreshServiceFn: async () => {
        // Real daemon restart: terminate daemon #1, wait 300ms, then spawn daemon #2 on a new PID/port.
        currentDaemon.child.kill("SIGTERM");
        await waitFor(() => !isAlive(daemon1Pid), { timeoutMs: 5_000, label: "daemon #1 exit" });
        await sleep(300);
        currentDaemon = await startTestDaemon();
        daemon2Pid = currentDaemon.pid;
        assert.notEqual(daemon2Pid, daemon1Pid, "daemon #2 must have a distinct OS PID");
      },
    });
    assert.equal(result.updated, true);
    assert.equal(result.forced, true);
    assert.equal(result.service_restarted, true);
    assert.equal(result.reopen_failed_agents.length, 0, JSON.stringify(result.reopen_failed_agents));
    assert.equal(result.reopened_agents.length, 2, "both background agents (A and C) must reopen");
    assert.equal(result.manual_reopen_agents.length, 1, "interactive terminal agent (B) must be manual");

    for (const reopened of result.reopened_agents) {
      if (reopened.pid) trackedPids.add(reopened.pid);
    }
  } finally {
    console.log = origLog;
  }

  // 6. Verify all 3 original OS agent processes really exited (including stuck Agent C via SIGTERM!).
  await waitFor(() => !isAlive(pidA) && !isAlive(pidB) && !isAlive(pidC), {
    timeoutMs: 3_000,
    label: "original agent OS processes to terminate",
  });
  assert.equal(isAlive(pidA), false, "Agent A must have exited cleanly");
  assert.equal(isAlive(pidB), false, "Agent B must have exited cleanly");
  assert.equal(isAlive(pidC), false, "Stuck Agent C must have been killed by SIGTERM");

  // 7. Verify both reopened background agents ACTUALLY registered into daemon #2 as live processes!
  const reopenedLive = await waitFor(async () => {
    const data = await daemonGet("/agent/local/sessions", currentDaemon.port);
    const live = (data.sessions || []).filter((s) => s.status === "running");
    return live.length === 2 ? live : null;
  }, { label: "both reopened background agents to register on daemon #2" });

  for (const session of reopenedLive) {
    trackedPids.add(session.pid);
    assert.ok(isAlive(session.pid), `reopened agent PID ${session.pid} must be alive`);
    assert.notEqual(session.pid, pidA);
    assert.notEqual(session.pid, pidC);
    const receipt = JSON.parse(readFileSync(join(receiptsDir, `${session.session_id}.json`), "utf8"));
    assert.ok(receipt.resumeId, "reopened agent must be launched with --resume");
    assert.equal(receipt.managed, true);
  }
  const resumedNativeIds = new Set(reopenedLive.map((s) => s.native_session_id));
  assert.ok(resumedNativeIds.has("nat_sess_e2e_a"), "Agent A must resume its original native session");
  assert.ok(resumedNativeIds.has("nat_e2e_c"), "Agent C must resume its original native session");

  const forcedText = forcedLines.join("\n");
  assert.match(forcedText, /Reopened 2 background Agent sessions:/);
  assert.match(forcedText, /Background Idle Task/);
  assert.match(forcedText, /Stuck Background Task/);
  assert.match(forcedText, /Stopped 1 interactive terminal session/);
  assert.match(forcedText, /originrouter codex resume nat_codex_b/);

  console.log("update force real-process E2E ok");
} finally {
  if (mockRegistryServer) {
    await new Promise((resolve) => mockRegistryServer.close(resolve));
  }
  for (const child of childHandles) {
    try { child.kill("SIGKILL"); } catch {}
  }
  for (const pid of trackedPids) {
    if (pid !== process.pid && isAlive(pid)) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
  rmSync(tmpRoot, { recursive: true, force: true });
}
