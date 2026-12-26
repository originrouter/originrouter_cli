import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { AgentCatalog } from "../src/persistence/agentCatalog.js";

const stateDir = mkdtempSync(join(tmpdir(), "originrouter-agent-catalog-"));
let clock = Date.parse("2026-07-22T00:00:00Z");
const now = () => new Date(clock++);
const catalog = new AgentCatalog({ stateDir, now });

const migration = catalog.migrateLegacySessions([
  {
    sessionId: "legacy-session-1",
    deviceId: "server-1",
    agent: "claude",
    cwd: "/srv/project-a",
    startedAt: "2026-07-20T01:00:00Z",
    exitedAt: "2026-07-20T01:30:00Z",
    status: "exited",
    runtime: "claude-pty",
    startedBy: "local-wrapper",
  },
]);
assert.deepEqual(migration, { migrated: 1, skipped: false });
assert.deepEqual(
  catalog.migrateLegacySessions([]),
  { migrated: 0, skipped: true },
  "legacy migration must be idempotent",
);

catalog.upsertSession({
  sessionId: "origin-session-1",
  conversationId: "conversation-1",
  runId: "run-1",
  agent: "codex",
  title: "Fix checkout idempotency",
  deviceId: "server-2",
  deviceName: "Build Server",
  cwd: stateDir,
  runtime: "codex-app-server",
  provider: "originrouter-cloud",
  model: "gpt-codex",
  permissionProfile: "guarded",
  startedBy: "app-remote",
  pid: 1234,
  startedAt: "2026-07-22T02:00:00Z",
});
catalog.updateSession("origin-session-1", {
  nativeSessionId: "thread-native-1",
  transcriptPath: join(stateDir, "codex-session.jsonl"),
});
catalog.recordEvent("origin-session-1", {
  type: "user.text",
  text: "Inspect the checkout callback and make it idempotent.",
  createdAt: "2026-07-22T02:00:01Z",
});
catalog.recordEvent("origin-session-1", {
  type: "agent.task.complete",
  summary: "Checkout callback fixed and tests passed.",
  createdAt: "2026-07-22T02:10:00Z",
});
catalog.recordEvent("origin-session-1", {
  type: "agent.tool_call.start",
  tool: "edit",
  input: { file_path: "lib/checkout.dart" },
  createdAt: "2026-07-22T02:05:00Z",
});
catalog.finishSession("origin-session-1", {
  status: "completed",
  exitedAt: "2026-07-22T02:11:00Z",
  exitCode: 0,
});

const search = catalog.listConversations({ search: "checkout" });
assert.equal(search.length, 1);
assert.equal(search[0].conversation_id, "conversation-1");
assert.equal(search[0].native_session_id, "thread-native-1");
assert.equal(search[0].runtime, "codex-app-server");
assert.equal(search[0].permission_profile, "guarded");
assert.equal(search[0].status, "completed");
assert.equal(search[0].transcript_available, true);
assert.equal(search[0].artifact_count, 1);

const detail = catalog.getConversation("conversation-1");
assert.equal(detail.runs.length, 1);
assert.equal(detail.artifacts.length, 1);
assert.equal(detail.artifacts[0].display_value, "lib/checkout.dart");
assert.equal(detail.first_prompt_preview, "Inspect the checkout callback and make it idempotent.");
assert.equal(detail.summary, "Checkout callback fixed and tests passed.");

catalog.upsertSession({
  sessionId: "short-native-session",
  conversationId: "short-native-conversation",
  runId: "short-native-run",
  agent: "codex",
  deviceId: "server-2",
  cwd: stateDir,
  runtime: "codex-pty",
});
catalog.recordEvent("short-native-session", {
  type: "user.text",
  text: "Return a fixed smoke-test value.",
});
catalog.recordEvent("short-native-session", {
  type: "agent.text",
  text: "ORIGINROUTER_ACTIVITY_SMOKE_OK",
});
catalog.recordEvent("short-native-session", {
  type: "agent.task.completed",
  status: "complete",
});
assert.equal(
  catalog.getConversation("short-native-conversation").summary,
  "ORIGINROUTER_ACTIVITY_SMOKE_OK",
);

const workspaces = catalog.listWorkspaces({ deviceId: "server-2" });
assert.equal(workspaces.length, 1);
assert.equal(workspaces[0].conversation_count, 2);
assert.equal(catalog.status().conversations, 3);
assert.equal(statSync(catalog.dbPath).mode & 0o777, 0o600);

catalog.upsertSession({
  sessionId: "collaboration-lead-session",
  conversationId: "collaboration-lead-conversation",
  runId: "shared-collaboration-run",
  agent: "codex",
  deviceId: "server-2",
  cwd: stateDir,
  workspaceTrusted: true,
});
catalog.upsertSession({
  sessionId: "collaboration-worker-session",
  conversationId: "collaboration-worker-conversation",
  runId: "shared-collaboration-run",
  agent: "claude",
  deviceId: "server-2",
  cwd: stateDir,
  workspaceTrusted: true,
});
catalog.upsertSession({
  sessionId: "collaboration-worker-session",
  conversationId: "collaboration-worker-conversation",
  runId: "shared-collaboration-run",
  agent: "claude",
  deviceId: "server-2",
  cwd: stateDir,
  workspaceTrusted: true,
  nativeSessionId: "claude-native-session",
});
const leadRun = catalog.getConversation("collaboration-lead-conversation").runs[0];
const workerDetail = catalog.getConversation("collaboration-worker-conversation");
assert.equal(leadRun.run_id, "shared-collaboration-run");
assert.equal(workerDetail.runs.length, 1);
assert.notEqual(workerDetail.runs[0].run_id, leadRun.run_id);
assert.match(workerDetail.runs[0].run_id, /^agent_run_/);
assert.equal(workerDetail.native_session_id, "claude-native-session");

for (let index = 0; index < 45; index += 1) {
  catalog.upsertSession({
    sessionId: `paged-session-${index}`,
    conversationId: `paged-conversation-${index}`,
    runId: `paged-run-${index}`,
    agent: "codex",
    title: `Paged conversation ${index}`,
    deviceId: "server-2",
    cwd: stateDir,
    status: "completed",
  });
}
const secondHistoryPage = catalog.listConversationPage({
  collection: "history",
  search: "Paged conversation",
  page: 2,
  pageSize: 20,
  autoArchiveDays: 0,
});
assert.equal(secondHistoryPage.conversations.length, 20);
assert.deepEqual(secondHistoryPage.pagination, {
  page: 2,
  page_size: 20,
  total: 45,
  total_pages: 3,
  has_more: true,
});

assert.ok(catalog.setConversationArchived("paged-conversation-0", true));
const archivedPage = catalog.listConversationPage({
  collection: "archived",
  search: "Paged conversation",
  page: 1,
  pageSize: 20,
  autoArchiveDays: 0,
});
assert.equal(archivedPage.pagination.total, 1);
assert.equal(archivedPage.conversations[0].conversation_id, "paged-conversation-0");
assert.ok(catalog.setConversationArchived("paged-conversation-0", false));
assert.equal(
  catalog.listConversationPage({
    collection: "archived",
    search: "Paged conversation",
    autoArchiveDays: 30,
  }).pagination.total,
  0,
);

catalog.upsertSession({
  sessionId: "claude-wrapper-session",
  conversationId: "claude:native-before-clear",
  runId: "claude-wrapper-run",
  agent: "claude",
  deviceId: "server-2",
  cwd: stateDir,
  runtime: "claude-pty",
});
catalog.updateSession("claude-wrapper-session", {
  conversationId: "claude:native-after-clear",
  nativeSessionId: "native-after-clear",
  transcriptPath: join(stateDir, "claude-after-clear.jsonl"),
});
const switchedConversation = catalog.getConversation(
  "claude:native-after-clear",
);
assert.equal(switchedConversation.runs.length, 1);
assert.equal(
  switchedConversation.runs[0].originrouter_session_id,
  "claude-wrapper-session",
);
assert.equal(switchedConversation.native_session_id, "native-after-clear");

const registeredOnlyPath = mkdtempSync(join(stateDir, "registered-workspace-"));
const registeredOnly = catalog.trustWorkspace(registeredOnlyPath, { deviceId: "server-2" });
rmSync(registeredOnlyPath, { recursive: true, force: true });
assert.equal(
  catalog.getRegisteredWorkspaceWithoutFilesystem(registeredOnly.canonical_path, {
    deviceId: "server-2",
  }).workspace_id,
  registeredOnly.workspace_id,
  "a target may inspect an existing registration without touching a protected path",
);

catalog.upsertSession({
  sessionId: "collab-worker-1",
  conversationId: "collab-conversation-1",
  runId: "acr_run-1",
  agent: "claude",
  cwd: stateDir,
  runtime: "claude-sdk",
  startedBy: "collaboration-runtime",
  status: "running",
});
assert.equal(catalog.listConversations({ includeArchived: true }).some(
  (conversation) => conversation.conversation_id === "collab-conversation-1",
), true);
assert.equal(catalog.listConversations({
  includeArchived: true,
  includeCollaboration: false,
}).some((conversation) => conversation.conversation_id === "collab-conversation-1"), false);

// A managed worker re-registers through its runtime after the supervisor has
// recorded the launch. That must not turn it into an ordinary history item.
catalog.upsertSession({
  sessionId: "collab-worker-1",
  startedBy: "local-sdk",
});
catalog.upsertSession({
  sessionId: "explicit-worker",
  conversationId: "explicit-worker-conversation",
  sessionKind: "collaboration",
  agent: "codex",
  startedBy: "local-app-server",
});
catalog.upsertSession({ sessionId: "explicit-worker", startedBy: "local-app-server" });
catalog.finishSession("collab-worker-1", { status: "completed" });
catalog.finishSession("explicit-worker", { status: "completed" });

// A long-lived session can be restarted after a shorter one on the same
// conversation: the newest started_at is then the *finished* run while an
// older run is still open. The card must describe the run that is open.
catalog.upsertSession({
  sessionId: "resumed-live-run",
  conversationId: "resumed-conversation",
  runId: "resumed-run-1",
  agent: "claude",
  title: "Resumed conversation",
  deviceId: "server-2",
  cwd: stateDir,
  status: "running",
  startedAt: "2026-07-19T00:00:00Z",
});
clock = Date.parse("2026-07-23T00:00:00Z");
catalog.upsertSession({
  sessionId: "resumed-done-run",
  conversationId: "resumed-conversation",
  runId: "resumed-run-2",
  agent: "claude",
  title: "Resumed conversation",
  deviceId: "server-2",
  cwd: stateDir,
  status: "completed",
  startedAt: "2026-07-23T00:00:00Z",
  exitedAt: "2026-07-23T00:05:00Z",
});
const resumed = catalog.listConversations({ includeArchived: true })
  .find((item) => item.conversation_id === "resumed-conversation");
assert.equal(resumed.status, "running", "an open run describes the conversation");

// The live run ends normally. With no run left open the card may describe any
// of the conversation's runs; what it must never do is keep claiming the
// conversation is still working.
clock = Date.parse("2026-07-24T00:00:00Z");
catalog.finishSession("resumed-live-run", { status: "stopped" });
assert.equal(
  ["running", "starting", "waiting_approval", "waiting_input", "waiting_device"]
    .includes(
      catalog.listConversations({ includeArchived: true })
        .find((item) => item.conversation_id === "resumed-conversation").status,
    ),
  false,
  "a finished conversation must not still read as active",
);

// The conversation activity stamp is a high-water mark: the catalog orders its
// list by it, so a stale finish stamp must not rewind it.
const activityBefore = catalog.getConversation("resumed-conversation").last_activity_at;
catalog.finishSession("resumed-live-run", {
  status: "stopped",
  exitedAt: "2026-07-19T00:00:00Z",
});
assert.equal(
  catalog.getConversation("resumed-conversation").last_activity_at,
  activityBefore,
  "a stale finish stamp must not rewind conversation activity",
);
// Simulate records persisted by the previous version, before provenance was
// preserved. Query-side filtering must hide them without rewriting the DB.
catalog.db.prepare("UPDATE agent_runs SET started_by = 'local-sdk' WHERE originrouter_session_id = ?")
  .run("collab-worker-1");
for (const id of ["collab-conversation-1", "explicit-worker-conversation"]) {
  assert.ok(catalog.getConversation(id), "internal collaboration history is retained");
  assert.equal(catalog.listConversations({ includeCollaboration: false }).some(
    (item) => item.conversation_id === id,
  ), false, "runtime registration must preserve collaboration isolation");
  assert.equal(catalog.listConversationPage({ includeCollaboration: false }).conversations.some(
    (item) => item.conversation_id === id,
  ), false, "paged history must apply the same isolation");
}

// A run the App started itself: the session id and the conversation id are
// two different strings, and the run is the only thing that knows both.
catalog.upsertSession({
  sessionId: "ags_app_started",
  conversationId: "agc_app_started",
  runId: "app-started-run",
  agent: "claude",
  title: "App started",
  deviceId: "server-2",
  cwd: stateDir,
  status: "completed",
  exitedAt: "2026-07-24T00:05:00Z",
});
const linked = catalog.listConversations({ includeArchived: true })
  .find((item) => item.conversation_id === "agc_app_started");
assert.equal(
  linked.session_id,
  "ags_app_started",
  "a conversation says which session its current run belongs to",
);
assert.equal(
  catalog.listConversationPage({
    collection: "history",
    search: "App started",
    page: 1,
    pageSize: 20,
    autoArchiveDays: 0,
  }).conversations[0].session_id,
  "ags_app_started",
  "the paged history carries the link too",
);
// The App reopens a run by the session id it was given, and for a run it
// started itself that is not the conversation's id.
assert.equal(
  catalog.getConversation("ags_app_started").conversation_id,
  "agc_app_started",
  "a conversation can be found by the session id it belongs to",
);

catalog.recordOsScopeGrant({
  scopeId: "darwin:desktop",
  deviceId: "device-1",
  subject: "/opt/homebrew/bin/node",
});
assert.equal(
  catalog.getOsScopeGrant("darwin:desktop", { deviceId: "device-1" })?.subject,
  "/opt/homebrew/bin/node",
);
assert.equal(
  catalog.listOsScopeGrants({ deviceId: "device-1" }).length,
  1,
);
catalog.clearOsScopeGrant({ scopeId: "darwin:desktop", deviceId: "device-1" });
assert.equal(catalog.getOsScopeGrant("darwin:desktop", { deviceId: "device-1" }), null);

catalog.close();

const reopened = new AgentCatalog({ stateDir, now });
assert.equal(reopened.listConversations({ includeCollaboration: false }).some(
  (item) => ["collab-conversation-1", "explicit-worker-conversation"].includes(item.conversation_id),
), false, "isolation survives a catalog restart");
assert.equal(reopened.getConversation("conversation-1").native_session_id, "thread-native-1");
assert.equal(reopened.listConversations({ search: "checkout.dart" }).length, 1);

const legacyDbPath = join(stateDir, "legacy-backfill.sqlite3");
const legacySeed = new AgentCatalog({ stateDir, dbPath: legacyDbPath, now });
const legacyDesktopProj = join(homedir(), "Desktop", "legacy-backfill-proj");
legacySeed.db.prepare(`
  INSERT INTO agent_workspaces(
    workspace_id, device_id, display_name, canonical_path, repo_root,
    trusted, unattended_authorized_at, unattended_authorization_subject,
    created_at, updated_at
  ) VALUES (?, ?, ?, ?, '', 1, ?, ?, ?, ?)
`).run(
  "ws_legacy_desktop",
  "device-legacy",
  "legacy-backfill-proj",
  legacyDesktopProj,
  "2026-10-27T02:06:32.461Z",
  process.execPath,
  "2026-10-27T02:06:32.461Z",
  "2026-10-27T02:06:32.461Z",
);
legacySeed.db.prepare("DELETE FROM catalog_meta WHERE key = 'os_scope_grants_backfilled_v1'").run();
legacySeed.db.prepare("DELETE FROM agent_os_scope_grants").run();
legacySeed.close();

const expectedScope = process.platform === "darwin" ? "darwin:desktop" : null;
const migrated = new AgentCatalog({ stateDir, dbPath: legacyDbPath, now });
if (expectedScope) {
  const backfilled = migrated.getOsScopeGrant(expectedScope, { deviceId: "device-legacy" });
  assert.equal(backfilled?.subject, process.execPath);
  assert.equal(backfilled?.granted_at, "2026-10-27T02:06:32.461Z");
  migrated.clearOsScopeGrant({ scopeId: expectedScope, deviceId: "device-legacy" });
  migrated.close();
  const afterRevoke = new AgentCatalog({ stateDir, dbPath: legacyDbPath, now });
  assert.equal(afterRevoke.getOsScopeGrant(expectedScope, { deviceId: "device-legacy" }), null, "revoked grant stays cleared across restarts");
  afterRevoke.close();
} else {
  migrated.close();
}
reopened.close();

console.log("agent catalog tests ok");
