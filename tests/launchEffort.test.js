// The launch-time reasoning level, end to end at the seams that pin it.
//
// A level the reader picks in the launch form travels: App payload →
// supervisor argv → session validation → the first query's settings file
// (Claude) or the first turn's collaboration mode (Codex). These tests pin
// the edges of that path: what the supervisor forwards, what the settings
// file carries, and what the projections let the App read beforehand.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ManagedAgentSupervisor } from "../src/daemon/managedAgentSupervisor.js";
import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import { createClaudeRuntimeSettingsOverride } from "../src/runtime/claudeSdkSession.js";
import {
  safeLocalControlProviders,
  safeRemoteShareCatalog,
} from "../src/agent/bridgeProjections.js";

const stateDir = mkdtempSync(join(tmpdir(), "originrouter-launch-effort-"));
process.env.ORIGINROUTER_HOME = stateDir;
const catalog = new AgentCatalog({ stateDir });
catalog.upsertSession({
  sessionId: "seed-session",
  agent: "codex",
  deviceId: "device-1",
  cwd: stateDir,
  workspaceTrusted: true,
  status: "completed",
});
const workspace = catalog.listWorkspaces()[0];

const spawns = [];
const supervisor = new ManagedAgentSupervisor({
  catalog,
  deviceId: "device-1",
  relayUrl: "https://relay.example.test",
  nodePath: "/usr/bin/node",
  binPath: "/opt/originrouter/bin/originrouter.js",
  spawnFn(command, args, options) {
    const child = new EventEmitter();
    child.pid = 4321;
    child.unref = () => {};
    spawns.push({ command, args, options });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  },
});

const argValue = (args, flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : null;
};

// A launch payload's effort reaches the session as argv.
const launch = await supervisor.start({
  launchId: "launch-effort-1",
  sessionId: "session-effort-1",
  agentType: "codex",
  workspaceId: workspace.workspace_id,
  permissionProfile: "guarded",
  effort: "high",
});
assert.equal(launch.accepted, true);
assert.equal(launch.launchStage, "process_started");
assert.equal(argValue(spawns[0].args, "--effort"), "high");

// A word that is not a level never reaches the session.
await supervisor.start({
  launchId: "launch-effort-2",
  sessionId: "session-effort-2",
  agentType: "claude",
  workspaceId: workspace.workspace_id,
  permissionProfile: "guarded",
  effort: "ludicrous",
});
assert.equal(spawns[1].args.includes("--effort"), false);

// Case is normalized at the boundary, not downstream.
await supervisor.start({
  launchId: "launch-effort-3",
  sessionId: "session-effort-3",
  agentType: "claude",
  workspaceId: workspace.workspace_id,
  permissionProfile: "guarded",
  effort: "  High ",
});
assert.equal(argValue(spawns[2].args, "--effort"), "high");

// A native launch is never told a level: its catalogue belongs to the
// running official process, so there is nothing a launch can pin.
await supervisor.start({
  launchId: "launch-effort-4",
  sessionId: "session-effort-4",
  agentType: "claude",
  workspaceId: workspace.workspace_id,
  permissionProfile: "guarded",
  nativeConfig: true,
  effort: "high",
});
assert.equal(spawns[3].args.includes("--effort"), false);

// Claude's first query reads the level out of the settings file.
{
  const override = createClaudeRuntimeSettingsOverride(
    { env: {}, provider: null, source: "inherited" },
    { effort: "high" },
  );
  const settings = JSON.parse(readFileSync(override.path, "utf8"));
  assert.equal(settings.effortLevel, "high");
  assert.equal(settings.alwaysThinkingEnabled, true);
  override.cleanup();
}

// `none` is the absence of thinking rather than a level of it.
{
  const override = createClaudeRuntimeSettingsOverride(
    { env: {}, provider: null, source: "inherited" },
    { effort: "none" },
  );
  const settings = JSON.parse(readFileSync(override.path, "utf8"));
  assert.equal(settings.alwaysThinkingEnabled, false);
  assert.equal("effortLevel" in settings, false);
  override.cleanup();
}

// Nobody picking a level means the file says nothing about one.
{
  const override = createClaudeRuntimeSettingsOverride(
    { env: {}, provider: null, source: "inherited" },
  );
  const settings = JSON.parse(readFileSync(override.path, "utf8"));
  assert.equal("effortLevel" in settings, false);
  assert.equal("alwaysThinkingEnabled" in settings, false);
  override.cleanup();
}

// The provider projection carries the levels the reader declared, so the
// App's launch form can draw its rows before any session exists.
{
  const providers = safeLocalControlProviders([
    {
      name: "mine",
      type: "proxy",
      models: [
        { id: "glm-5.3-flash", enabled: true, effortLevels: ["low", "medium", "high", "bogus"] },
        "legacy-string-model",
      ],
    },
  ]);
  assert.deepEqual(providers[0].models[0].effortLevels, ["low", "medium", "high"]);
  assert.equal("effortLevels" in providers[0].models[1], false);
}

// A shared model keeps its levels across the projection too.
{
  const catalogEntries = safeRemoteShareCatalog([
    {
      provider: "mine/glm-5.3-flash",
      model: "glm-5.3-flash",
      effortLevels: ["low", "medium"],
    },
  ]);
  assert.deepEqual(catalogEntries[0].effortLevels, ["low", "medium"]);
}

console.log("launch effort tests passed");
