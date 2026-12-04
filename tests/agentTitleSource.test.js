import assert from "node:assert/strict";
import { appendFileSync, realpathSync, renameSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  defaultConversationTitle,
  looksLikePlaceholderTitle,
  parseClaudeTitleRecords,
  readAgyConversationName,
  readAgentSessionTitle,
  readClaudeTranscriptTitle,
  readCodexThreadTitle,
  resolveConversationTitle,
  safeTitleText,
} from "../src/agent/agentTitleSource.js";
import { randomUUID } from "node:crypto";
import { claudeTranscriptPathForSession } from "../src/runtime/claudeConversationHistory.js";
import { nativeTitleProvider } from "../src/agent/nativeTitleProvider.js";
import Database from "better-sqlite3";
import { AgentCatalog } from "../src/persistence/agentCatalog.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";

// The placeholder is ours, not the conversation's. "Claude Code" is the
// agent's own name in the title slot, and it used to be treated as a title
// somebody had chosen — which is how a conversation could never show
// anything else again.
assert.equal(defaultConversationTitle("claude"), "claude session");
assert.equal(defaultConversationTitle("codex"), "codex session");
assert.equal(defaultConversationTitle("agy"), "antigravity session");
assert.equal(defaultConversationTitle(""), "agent session");

// The set is relative to the agent: "Claude Code" is a placeholder for a
// Claude conversation, and nothing else.
for (const [placeholder, agentType] of [
  ["", "claude"],
  ["agent session", "claude"],
  ["Agent Session", "claude"],
  ["claude session", "claude"],
  ["Claude session", "claude"],
  ["claude code", "claude"],
  ["Claude Code", "claude"],
  ["claude", "claude"],
  ["codex", "codex"],
  ["Codex", "codex"],
  ["codex session", "codex"],
  ["Codex session", "codex"],
  // agy's placeholder is written under its display name; the wire-id
  // spelling stays in the set for rows written before the rename.
  ["agy", "agy"],
  ["agy session", "agy"],
  ["agy code", "agy"],
  ["antigravity", "agy"],
  ["antigravity session", "agy"],
  ["Antigravity session", "agy"],
  ["antigravity code", "agy"],
]) {
  assert.equal(
    looksLikePlaceholderTitle(placeholder, agentType),
    true,
    `"${placeholder}" is a placeholder for ${agentType}`,
  );
}
assert.equal(looksLikePlaceholderTitle("Claude Code", "codex"), false);
assert.equal(looksLikePlaceholderTitle("antigravity session", "claude"), false);
assert.equal(looksLikePlaceholderTitle("Fix the checkout", "claude"), false);

assert.equal(safeTitleText("  hello  "), "hello");
assert.equal(safeTitleText(null), "");
assert.equal(safeTitleText("x".repeat(400)).length, 191);

// A title is the newest one Claude Code wrote. Both record shapes have been
// seen on disk, and the SDK reads the same field.
assert.equal(
  parseClaudeTitleRecords([
    JSON.stringify({ type: "ai-title", aiTitle: "first" }),
    JSON.stringify({ type: "ai-title", aiTitle: "second" }),
  ].join("\n")),
  "second",
);
assert.equal(
  parseClaudeTitleRecords(JSON.stringify({ type: "ai-title", title: "from title field" })),
  "from title field",
);
assert.equal(parseClaudeTitleRecords("not json\n{\"aiTitle\":\"kept\"}"), "kept");
assert.equal(parseClaudeTitleRecords(""), "");

const workDir = mkdtempSync(join(tmpdir(), "originrouter-title-source-"));
try {
  const transcriptPath = join(workDir, "session.jsonl");
  writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }),
      JSON.stringify({ type: "ai-title", aiTitle: "检查结算流程" }),
      "",
    ].join("\n"),
  );
  assert.equal(readClaudeTranscriptTitle(transcriptPath), "检查结算流程");
  assert.equal(readClaudeTranscriptTitle(join(workDir, "missing.jsonl")), "");
  assert.equal(readClaudeTranscriptTitle(""), "");

  // A title written after the file grew past the tail window still counts:
  // the newest one is near the end.
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({ type: "ai-title", aiTitle: "old" })}\n${"x".repeat(200 * 1024)}\n${JSON.stringify({ type: "ai-title", aiTitle: "new" })}\n`,
  );
  assert.equal(readClaudeTranscriptTitle(transcriptPath), "new");

  // Codex keeps one line per update; the last line for a thread wins.
  const codexHome = join(workDir, "codex");
  mkdirSync(codexHome);
  writeFileSync(
    join(codexHome, "session_index.jsonl"),
    [
      JSON.stringify({ id: "thread-1", thread_name: "first name" }),
      JSON.stringify({ id: "thread-2", thread_name: "other thread" }),
      JSON.stringify({ id: "thread-1", thread_name: "final name" }),
    ].join("\n"),
  );
  assert.equal(readCodexThreadTitle("thread-1", { codexHome }), "final name");
  assert.equal(readCodexThreadTitle("thread-2", { codexHome }), "other thread");
  assert.equal(readCodexThreadTitle("thread-3", { codexHome }), "");
  assert.equal(readCodexThreadTitle("", { codexHome }), "");

  assert.equal(
    readAgentSessionTitle({ agentType: "codex", nativeSessionId: "thread-1", codexHome }),
    "final name",
  );
  assert.equal(
    readAgentSessionTitle({ agentType: "claude", transcriptPath }),
    "new",
  );
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

// The one rule: a title somebody chose beats a title the agent produced,
// which beats a placeholder.
assert.deepEqual(
  resolveConversationTitle({
    existing: "My name",
    existingIsCustom: true,
    agentTitle: "The agent's name",
    agentType: "claude",
  }),
  { title: "My name", isCustom: true },
);
assert.deepEqual(
  resolveConversationTitle({
    existing: "claude session",
    existingIsCustom: false,
    agentTitle: "The agent's name",
    agentType: "claude",
  }),
  { title: "The agent's name", isCustom: false },
);
assert.deepEqual(
  resolveConversationTitle({
    existing: "claude session",
    existingIsCustom: false,
    agentTitle: "",
    agentType: "claude",
    requested: "Claude Code",
  }),
  { title: "claude session", isCustom: false },
);
assert.deepEqual(
  resolveConversationTitle({
    existing: "",
    existingIsCustom: false,
    agentTitle: "",
    agentType: "claude",
    requested: "A name from the launcher",
  }),
  { title: "A name from the launcher", isCustom: false },
);

// The catalog is where the rule is enforced for real: a placeholder written
// at launch gives way to the title the agent produced, and a rename is never
// clobbered.
const stateDir = mkdtempSync(join(tmpdir(), "originrouter-title-catalog-"));
try {
  let clock = Date.parse("2026-10-29T00:00:00Z");
  const catalog = new AgentCatalog({ stateDir, now: () => new Date(clock++) });

  catalog.upsertSession({
    sessionId: "session-app",
    conversationId: "conversation-app",
    runId: "run-app",
    agent: "claude",
    title: "Claude Code",
    deviceId: "device-1",
    cwd: stateDir,
    runtime: "claude-sdk",
    status: "running",
  });
  assert.equal(
    catalog.nativeTitleRowById("conversation-app").title,
    "",
    "an unnamed conversation is stored empty",
  );
  assert.equal(
    catalog.getConversation("conversation-app").title_is_custom,
    false,
    "a placeholder must never latch as a title somebody chose",
  );

  catalog.updateSession("session-app", {
    title: "Fix the checkout idempotency",
    titleIsCustom: false,
  });
  assert.equal(
    catalog.getConversation("conversation-app").title,
    "Fix the checkout idempotency",
    "the agent's title replaces the placeholder",
  );

  // A rename sticks: a later automatic title must not undo it.
  catalog.renameConversation("conversation-app", "The name I chose");
  catalog.updateSession("session-app", {
    title: "A different automatic title",
  });
  assert.equal(
    catalog.getConversation("conversation-app").title,
    "The name I chose",
    "a rename is never overwritten by an automatic title",
  );
  const registry = new ExternalAgentRegistry({ catalog });
  registry.register({ sessionId: "session-app", conversationId: "conversation-app",
    runId: "run-app", agent: "claude", title: "Old automatic title" });
  registry.update("session-app", { title: "New automatic title" });
  registry.register({ sessionId: "session-app", conversationId: "conversation-app",
    runId: "run-app", agent: "claude", title: "Stale launch title", titleIsCustom: true });
  assert.equal(catalog.getConversation("conversation-app").title, "The name I chose",
    "legacy registration and title updates cannot undo a rename");

  // A conversation with no title of its own keeps the placeholder.
  catalog.upsertSession({
    sessionId: "session-plain",
    conversationId: "conversation-plain",
    runId: "run-plain",
    agent: "codex",
    deviceId: "device-1",
    cwd: stateDir,
    runtime: "codex-app-server",
    status: "running",
  });
  assert.equal(catalog.nativeTitleRowById("conversation-plain").title, "");
  assert.equal(catalog.getConversation("conversation-plain").title, "codex session");
} finally {
  rmSync(stateDir, { recursive: true, force: true });
}



// A completed native run can receive its title after the activity cursor passed it.
{
  const dir = mkdtempSync(join(tmpdir(), "or-late-title-"));
  const catalog = new AgentCatalog({ stateDir: dir });
  try {
    const transcriptPath = join(dir, "thread.jsonl");
    writeFileSync(transcriptPath, JSON.stringify({ type: "ai-title", aiTitle: "Late title" }));
    catalog.upsertSession({ agent: "claude", sessionId: "late", nativeSessionId: "native-late",
      status: "stopped", transcriptPath });
    const before = catalog.getConversation("late");
    catalog.db.prepare("DELETE FROM agent_catalog_insert_queue").run();
    await catalog.refreshMissingNativeTitles();
    const after = catalog.getConversation("late");
    assert.equal(after.title, "Late title");
    assert.equal(after.last_activity_at, before.last_activity_at);
    assert.equal(after.title_is_custom, false);
    assert.deepEqual(catalog.listPendingCatalogInserts().map(row => row.conversation_id), ["late"]);
  } finally { catalog.close(); rmSync(dir, { recursive: true, force: true }); }
}

{
  const home = mkdtempSync(join(tmpdir(), "or-native-title-"));
  try {
    const dir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(dir, "cache"), { recursive: true });
    writeFileSync(join(dir, "cache", "conversation_metadata.json"), JSON.stringify({
      conversations: { one: { summary: { Title: "", Preview: "Opening preview" } } },
    }));
    const db = new Database(join(dir, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries(conversation_id, title, preview)");
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run("one", "", "Opening preview");
    assert.deepEqual(readAgyConversationName("one", home), { title: "", preview: "Opening preview" });
    db.prepare("UPDATE conversation_summaries SET title = ?").run("   ");
    assert.deepEqual(readAgyConversationName("one", home), { title: "", preview: "Opening preview" });
    db.prepare("UPDATE conversation_summaries SET title = ?").run("agy session");
    assert.deepEqual(readAgyConversationName("one", home), { title: "", preview: "Opening preview" });
    db.prepare("UPDATE conversation_summaries SET preview = ?").run("Newer database preview");
    assert.equal(readAgyConversationName("one", home).preview, "Newer database preview");
    db.prepare("UPDATE conversation_summaries SET title = ?").run("Native name");
    assert.equal(readAgyConversationName("one", home).title, "Native name");
    db.close();
    const codex = new Database(join(home, "state_5.sqlite"));
    codex.exec("CREATE TABLE threads(id, title)");
    codex.prepare("INSERT INTO threads VALUES (?, ?)").run("one", "Thread from native store");
    codex.close();
    assert.equal(readCodexThreadTitle("one", { codexHome: home }), "Thread from native store");

    // Bidirectional sync: Claude custom-title takes precedence over ai-title
    // and writeNativeConversationTitle updates Claude/Codex native stores while
    // safely declining direct DB mutation for agy.
    assert.equal(
      parseClaudeTitleRecords([
        JSON.stringify({ type: "ai-title", aiTitle: "Auto title" }),
        JSON.stringify({ type: "custom-title", customTitle: "User rename", sessionId: "cl-1" }),
        JSON.stringify({ type: "ai-title", aiTitle: "Later auto title" }),
      ].join("\n")),
      "User rename",
    );
    const claudeFile = join(home, "claude-session.jsonl");
    writeFileSync(claudeFile, [
      JSON.stringify({ type: "custom-title", customTitle: "Chosen" }),
      JSON.stringify({ type: "user", message: "x".repeat(200_000) }),
      JSON.stringify({ type: "ai-title", aiTitle: "Automatic" }),
    ].join("\n"));
    assert.equal(readClaudeTranscriptTitle(claudeFile), "Chosen");
  } finally { rmSync(home, { recursive: true, force: true }); }
}
console.log("agent title source tests ok");

// Opening prompt fallback and transcript summary follow the native ID across
// launches without tracking mutable last-prompt turns, while an explicit rename
// (even to the same text) still waits for a real provider title record.
{
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "or-picker-")));
  const oldConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const catalog = new AgentCatalog({ stateDir: dir });
  const registry = new ExternalAgentRegistry({ catalog });
  try {
    const id = randomUUID();
    const path = claudeTranscriptPathForSession(cwd, id);
    mkdirSync(dirname(path), { recursive: true });
    const append = record => appendFileSync(path, JSON.stringify({ ...record, sessionId: id }) + "\n");
    const launch = { agent: "claude", nativeSessionId: id, sessionId: "terminal", cwd, transcriptPath: path };
    registry.register(launch);
    await catalog.refreshMissingNativeTitles();
    // Internal commands and slash commands must never pollute the opening prompt fallback.
    append({ type: "user", isMeta: true, message: { role: "user", content: "<local-command-caveat>ignore</local-command-caveat>" } });
    append({ type: "user", message: { role: "user", content: "<command-name>/clear</command-name>" } });
    catalog.recordEvent("terminal", { type: "user.text", text: "/clear" });
    append({ type: "user", parentUuid: null, isSidechain: false, uuid: randomUUID(), cwd, timestamp: new Date().toISOString(),
      message: { role: "user", content: "hello" } });
    catalog.recordEvent("terminal", { type: "agent.task.complete" });
    await catalog.refreshMissingNativeTitles();
    const row = catalog.getConversation("terminal");
    assert.equal(row.first_prompt_preview, "hello");
    assert.equal(row.title, "claude session");
    assert.equal(row.title_is_custom, false);
    assert.equal(row.title_revision, 0);
    assert.equal(registry.list()[0].first_prompt_preview, "hello");

    // Later prompts do not churn the opening prompt fallback.
    append({ type: "last-prompt", lastPrompt: "Second prompt" });
    catalog.recordEvent("terminal", { type: "user.text", text: "Second prompt" });
    catalog.recordEvent("terminal", { type: "agent.task.complete" });
    await catalog.refreshMissingNativeTitles();
    assert.equal(catalog.getConversation("terminal").first_prompt_preview, "hello");
    assert.equal(catalog.getConversation("terminal").title, "claude session");

    // A Claude transcript summary promotes the automatic title and is searchable.
    append({ type: "summary", summary: "Picker summary" });
    append({ type: "last-prompt", lastPrompt: "Third prompt" });
    catalog.recordEvent("terminal", { type: "agent.task.complete" });
    await catalog.refreshMissingNativeTitles();
    assert.equal(catalog.getConversation("terminal").title, "Picker summary");
    assert.equal(catalog.getConversation("terminal").title_is_custom, false);
    assert.equal(catalog.getConversation("terminal").first_prompt_preview, "hello");
    assert.equal(catalog.listConversations({ search: "Picker summary" })[0].conversation_id, "terminal");

    renameSync(path, path + ".unavailable");
    catalog.recordEvent("terminal", { type: "agent.task.complete" });
    await catalog.refreshMissingNativeTitles();
    assert.equal(catalog.getConversation("terminal").title, "Picker summary");
    assert.equal(catalog.getConversation("terminal").first_prompt_preview, "hello");
    renameSync(path + ".unavailable", path);

    const resumed = catalog.upsertSession({ ...launch, sessionId: "resumed", conversationId: "remote" });
    assert.equal(resumed.title, "Picker summary");
    assert.equal(resumed.first_prompt_preview, "hello");
    const fresh = catalog.upsertSession({ ...launch, sessionId: "fresh", nativeSessionId: randomUUID(),
      conversationId: "terminal", transcriptPath: "" });
    assert.equal(fresh.first_prompt_preview, "");
    assert.equal(fresh.title, "claude session");
    assert.notEqual(fresh.conversation_id, resumed.conversation_id);

    // Renaming to the same text as the fallback/summary still waits for an official provider title.
    catalog.renameConversation(resumed.conversation_id, "Picker summary");
    const pending = catalog.nativeTitleRowById(resumed.conversation_id);
    assert.equal(pending.local_title_request, "Picker summary");
    const provider = nativeTitleProvider();
    assert.equal((await provider.read(pending)).title, "");
    append({ type: "custom-title", customTitle: "Picker summary" });
    assert.equal((await provider.read(pending)).title, "Picker summary");
    provider.close();
  } finally {
    catalog.close();
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = oldConfig;
    rmSync(dir, { recursive: true, force: true });
  }
}
