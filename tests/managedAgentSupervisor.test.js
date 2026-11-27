import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ManagedAgentSupervisor } from "../src/daemon/managedAgentSupervisor.js";
import { AgentCatalog } from "../src/persistence/agentCatalog.js";

const stateDir = mkdtempSync(join(tmpdir(), "originrouter-managed-launch-"));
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
let child;
const supervisor = new ManagedAgentSupervisor({
  catalog,
  deviceId: "device-1",
  relayUrl: "https://relay.example.test",
  nodePath: "/usr/bin/node",
  binPath: "/opt/originrouter/bin/originrouter.js",
  spawnFn(command, args, options) {
    child = new EventEmitter();
    child.pid = 4321;
    child.unref = () => {};
    spawns.push({ command, args, options });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  },
});

const restrictedTemplate = {
  allowed_scopes: ['read_tools'], applicability: {device_id: 'other-device'},
  instructions: 'Review reads', name: 'Restricted', protocol_version: '1', template_id: 'ait_restricted123',
};
const policySnapshot = {...restrictedTemplate, version: 1,
  content_hash: createHash('sha256').update(JSON.stringify(restrictedTemplate)).digest('hex')};
await assert.rejects(supervisor.start({launchId:'wrong-device',sessionId:'wrong-device',agentType:'codex',
  workspaceId:workspace.workspace_id,permissionProfile:'ai_review',aiReviewPolicy:policySnapshot}),
  {code:'AI_REVIEW_POLICY_NOT_APPLICABLE'});
assert.equal(spawns.length, 0);

const launched = await supervisor.start({
  launchId: "launch-1",
  sessionId: "session-1",
  conversationId: "conversation-1",
  runId: "run-1",
  taskId: "task-1",
  agentType: "codex",
  workspaceId: workspace.workspace_id,
  initialMessage: "Fix the checkout callback.",
  provider: "originrouter-cloud",
  model: "gpt-codex",
  permissionProfile: "guarded",
});
assert.equal(launched.accepted, true);
assert.equal(launched.pid, 4321);
assert.equal(spawns.length, 1);
assert.equal(spawns[0].command, "/usr/bin/node");
assert.equal(spawns[0].options.cwd, workspace.canonical_path);
assert.equal(spawns[0].options.env.ORIGINROUTER_MANAGED_AGENT, "1");
assert.ok(spawns[0].args.includes("codex-app-server"));
assert.ok(spawns[0].args.includes("--originrouter-conversation"));
assert.ok(spawns[0].args.includes("--originrouter-workspace"));
assert.ok(spawns[0].args.includes("--originrouter-task"));
assert.ok(spawns[0].args.includes("task-1"));
assert.ok(spawns[0].args.includes(workspace.workspace_id));
assert.ok(spawns[0].args.includes("--originrouter-title"));
assert.ok(spawns[0].args.includes("Fix the checkout callback."));
assert.ok(!spawns[0].args.includes("--originrouter-session-kind"),
  "ordinary remote launches stay visible and controllable");

const duplicate = await supervisor.start({
  launchId: "launch-1",
  sessionId: "session-1",
  agentType: "codex",
  workspaceId: workspace.workspace_id,
});
assert.equal(duplicate.duplicate, true);
assert.equal(spawns.length, 1);

await assert.rejects(
  supervisor.start({
    launchId: "launch-2",
    sessionId: "session-2",
    agentType: "claude",
    workspaceId: "/unregistered/workspace",
  }),
  (error) => error.code === "WORKSPACE_NOT_FOUND",
);

child.emit("exit", 0, null);
assert.equal(catalog.getConversation("conversation-1").status, "completed");

catalog.updateSession("session-1", { nativeSessionId: "thread-native-1" });
const resumed = await supervisor.start({
  launchId: "launch-resume-1",
  sessionId: "session-resume-1",
  conversationId: "conversation-1",
  resumeConversationId: "conversation-1",
  nativeSessionId: "thread-native-1",
  runId: "run-resume-1",
  agentType: "codex",
  workspaceId: workspace.workspace_id,
  initialMessage: "Continue from the previous thread.",
  permissionProfile: "manual",
});
assert.equal(resumed.conversationId, "conversation-1");
assert.ok(spawns[1].args.includes("--resume"));
assert.ok(spawns[1].args.includes("thread-native-1"));

await assert.rejects(
  supervisor.start({
    launchId: "launch-resume-invalid",
    sessionId: "session-resume-invalid",
    conversationId: "conversation-1",
    resumeConversationId: "conversation-1",
    nativeSessionId: "wrong-thread",
    runId: "run-resume-invalid",
    agentType: "codex",
    workspaceId: workspace.workspace_id,
  }),
  (error) => error.code === "RESUME_SESSION_MISMATCH",
);

const restartedSupervisor = new ManagedAgentSupervisor({
  catalog,
  deviceId: "device-1",
  relayUrl: "https://relay.example.test",
  spawnFn() {
    throw new Error("persistent duplicate must not spawn a second process");
  },
});
const persistedDuplicate = await restartedSupervisor.start({
  launchId: "launch-resume-1",
  sessionId: "session-resume-1",
  conversationId: "conversation-1",
  runId: "run-resume-1",
  agentType: "codex",
  workspaceId: workspace.workspace_id,
  resumeConversationId: "conversation-1",
  nativeSessionId: "thread-native-1",
});
assert.equal(persistedDuplicate.duplicate, true);
assert.equal(persistedDuplicate.conversationId, "conversation-1");

const inheritedChild = join(workspace.canonical_path, "inherited-child");
mkdirSync(inheritedChild);
const inheritedLaunch = await supervisor.start({
  launchId: "launch-inherited-child",
  sessionId: "session-inherited-child",
  conversationId: "conversation-inherited-child",
  runId: "run-inherited-child",
  agentType: "codex",
  workspaceId: inheritedChild,
  permissionProfile: "guarded",
});
assert.equal(inheritedLaunch.accepted, true);
assert.equal(inheritedLaunch.workspacePath, inheritedChild);
assert.notEqual(inheritedLaunch.workspaceId, workspace.workspace_id);
assert.equal(spawns.at(-1).options.cwd, inheritedChild);
assert.equal(catalog.getWorkspace(inheritedChild, { deviceId: "device-1" }).trusted, true);

await supervisor.start({
  launchId: "launch-cancelled",
  sessionId: "session-cancelled",
  conversationId: "conversation-cancelled",
  runId: "run-cancelled",
  agentType: "claude",
  workspaceId: workspace.workspace_id,
});
catalog.finishSession("session-cancelled", { status: "stopped" });
child.emit("exit", 0, null);
const cancelledRun = catalog
  .getConversation("conversation-cancelled")
  .runs.find((item) => item.originrouter_session_id === "session-cancelled");
assert.equal(cancelledRun.status, "stopped");

const budgetBlockedSupervisor = new ManagedAgentSupervisor({
  catalog,
  deviceId: "device-1",
  relayUrl: "https://relay.example.test",
  agentBudgetStore: {
    status(scope, agent) {
      return { blocked: scope === "agent" && agent === "codex" };
    },
  },
});
await assert.rejects(
  budgetBlockedSupervisor.start({
    launchId: "launch-budget-blocked",
    sessionId: "session-budget-blocked",
    conversationId: "conversation-budget-blocked",
    runId: "run-budget-blocked",
    agentType: "codex",
    workspaceId: workspace.workspace_id,
  }),
  (error) => error.code === "AGENT_BUDGET_EXHAUSTED",
);
for (const agentType of ["claude", "codex"]) {
  const sessionId = `explicit-${agentType}-worker`;
  await supervisor.start({
    launchId: sessionId,
    sessionId,
    runId: `run-${sessionId}`,
    agentType,
    workspaceId: workspace.workspace_id,
    sessionKind: "collaboration",
  });
  const args = spawns.at(-1).args;
  assert.equal(args[args.indexOf("--originrouter-session-kind") + 1], "collaboration");
  assert.equal(catalog.getConversation(sessionId).runs[0].started_by, "collaboration-runtime");
  assert.ok(!catalog.listConversations({ includeCollaboration: false }).some(
    (item) => item.conversation_id === sessionId,
  ));
  child.emit("exit", 0, null);
}

// Verify that an already-authorized protected workspace can be launched by
// absolute path without tripping the raw-path preflight, while an unauthorized
// protected path is still rejected before touching the filesystem.
{
  const fakeProtectedPath = join(
    process.env.HOME || "/Users/tester",
    "Desktop",
    "authorized-demo-workspace",
  );
  const protectedCatalog = {
    getLaunchReceipt: () => null,
    getRegisteredWorkspaceWithoutFilesystem(path) {
      if (path === fakeProtectedPath) {
        return {
          workspace_id: "ws-protected-auth",
          device_id: "device-1",
          display_name: "authorized-demo-workspace",
          canonical_path: fakeProtectedPath,
          trusted: true,
          unattended_authorized_at: "2026-11-27T00:00:00.000Z",
          unattended_authorization_subject: process.execPath,
        };
      }
      return null;
    },
    getWorkspace(ref) {
      if (ref === fakeProtectedPath) {
        return {
          workspace_id: "ws-protected-auth",
          device_id: "device-1",
          display_name: "authorized-demo-workspace",
          canonical_path: workspace.canonical_path,
          trusted: true,
          unattended_authorized_at: "2026-11-27T00:00:00.000Z",
          unattended_authorization_subject: process.execPath,
        };
      }
      return null;
    },
    upsertSession() {},
    recordLaunchReceipt() {},
    finishSession() {},
  };
  const protectedSupervisor = new ManagedAgentSupervisor({
    catalog: protectedCatalog,
    deviceId: "device-1",
    relayUrl: "https://relay.example.test",
    nodePath: "/usr/bin/node",
    binPath: "/opt/originrouter/bin/originrouter.js",
    spawnFn(command, args, options) {
      const c = new EventEmitter();
      c.pid = 5432;
      c.unref = () => {};
      spawns.push({ command, args, options });
      queueMicrotask(() => c.emit("spawn"));
      return c;
    },
  });
  const okAuthorized = await protectedSupervisor.start({
    launchId: "launch-protected-authorized",
    sessionId: "session-protected-authorized",
    conversationId: "conv-protected-authorized",
    runId: "run-protected-authorized",
    agentType: "claude",
    workspaceId: fakeProtectedPath,
  });
  assert.equal(okAuthorized.accepted, true);
  assert.equal(okAuthorized.workspaceId, "ws-protected-auth");

  const unauthorizedProtectedPath = join(
    process.env.HOME || "/Users/tester",
    "Desktop",
    "unauthorized-demo-workspace",
  );
  await assert.rejects(
    protectedSupervisor.start({
      launchId: "launch-protected-unauthorized",
      sessionId: "session-protected-unauthorized",
      conversationId: "conv-protected-unauthorized",
      runId: "run-protected-unauthorized",
      agentType: "claude",
      workspaceId: unauthorizedProtectedPath,
    }),
    (error) => Boolean(error.code) && error.code !== "WORKSPACE_NOT_FOUND",
  );
}
catalog.close();

console.log("managed Agent supervisor tests ok");
