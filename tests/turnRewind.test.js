import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RewindSettingsService } from "../src/rewind/rewindSettings.js";
import { FileHistoryStore } from "../src/rewind/fileHistoryStore.js";
import { startClaudeHookServer } from "../src/adapters/claude/hookServer.js";

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: dir });
  writeFileSync(join(dir, "app.dart"), "void main() => print('v1');\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

test("relative paths fall back to the recorded session workspace for capture and completion", (t) => {
  const root = mkdtempSync(join(tmpdir(), "or-rewind-relative-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new FileHistoryStore({ stateDir: join(root, "state") });
  const filePath = join(root, "existing.txt");
  writeFileSync(filePath, "original\n");
  const entry = { sessionId: "s", turnId: "t", filePath: "existing.txt" };
  assert.deepEqual(store.captureBeforeWrite(entry), {
    recorded: false, reason: "workspace_unavailable",
  });
  store.captureBeforeWrite({
    sessionId: "s", turnId: "t0", filePath, workspace: root, engine: "claude",
  });
  const captured = store.captureBeforeWrite(entry);
  assert.equal(captured.existedBefore, true);
  writeFileSync(filePath, "agent edit\n");
  assert.equal(store.recordAfterWrite(entry), true);
  const preview = store.previewRewind({ sessionId: "s", targetTurnId: "t" });
  assert.deepEqual(preview.files.map((file) => file.path), [captured.path]);
  assert.equal(preview.files[0].externalConflict, false);
});

test("Stage 1 Rewind: 3-level toggle, write-once multi-edit, reverse restore, JSONL truncate & full Redo", async () => {
  const root = mkdtempSync(join(tmpdir(), "or-rewind-test-"));
  const stateDir = join(root, "state");
  const ws = join(root, "repo");
  const externalFile = join(root, "Desktop_plan.md");
  try {
    initGitRepo(ws);
    writeFileSync(externalFile, "# Plan v1\n");

    let storedCfg = {};
    const settings = new RewindSettingsService({
      stateDir,
      read: () => ({ agent: { rewind: storedCfg } }),
      write: (next) => { storedCfg = next; },
    });
    const store = new FileHistoryStore({ stateDir, settingsService: settings });

    // 3-level toggle precedence: session > workspace > device
    assert.equal(settings.isEnabled({ workspacePath: ws, sessionId: "s1" }), true);
    await settings.set({ enabled: true, workspaceOverrides: { [ws]: "disabled" } });
    assert.equal(settings.isEnabled({ workspacePath: ws, sessionId: "s1" }), false);
    settings.setSessionOverride("s1", true);
    assert.equal(settings.isEnabled({ workspacePath: ws, sessionId: "s1" }), true);
    settings.clearSessionOverride("s1");
    await settings.set({ enabled: true, workspaceOverrides: {} });

    // Prepare fake Claude JSONL with 2 turns
    const convFile = join(root, "session.jsonl");
    const origLines = [
      { type: "user", uuid: "u0", parentUuid: null, message: { role: "user", content: "turn 0" } },
      { type: "assistant", uuid: "a0", parentUuid: "u0", message: { role: "assistant", content: [{ type: "text", text: "ok 0" }] } },
      { type: "system", subtype: "turn_duration", uuid: "d0", parentUuid: "a0" },
      { type: "user", uuid: "u1", parentUuid: "d0", message: { role: "user", content: "turn 1" } },
      { type: "assistant", uuid: "a1", parentUuid: "u1", message: { role: "assistant", content: [{ type: "text", text: "ok 1" }] } },
      { type: "system", subtype: "turn_duration", uuid: "d1", parentUuid: "a1" },
    ];
    writeFileSync(convFile, origLines.map((l) => JSON.stringify(l)).join("\n") + "\n");

    // Turn 0: edit app.dart TWICE in same turn (verify write-once before_blob!)
    store.captureBeforeWrite({ sessionId: "s1", turnId: "t0", turnIndex: 0, filePath: join(ws, "app.dart"), workspace: ws, engine: "claude" });
    writeFileSync(join(ws, "app.dart"), "void main() => print('v2_mid');\n");
    store.recordAfterWrite({ sessionId: "s1", turnId: "t0", filePath: join(ws, "app.dart") });
    // Second edit in same turn must NOT overwrite before_blob ('v1')!
    const dup = store.captureBeforeWrite({ sessionId: "s1", turnId: "t0", turnIndex: 0, filePath: join(ws, "app.dart"), workspace: ws, engine: "claude" });
    assert.equal(dup.deduplicated, true);
    writeFileSync(join(ws, "app.dart"), "void main() => print('v2_final');\n");
    store.recordAfterWrite({ sessionId: "s1", turnId: "t0", filePath: join(ws, "app.dart") });

    // Turn 1 (by Co-Pilot teammate!): creates new file in subdir + edits external file + runs bash
    const newFile = join(ws, "lib/generated/new_feature.dart");
    store.captureBeforeWrite({ sessionId: "s1", turnId: "t1", turnIndex: 1, filePath: newFile, workspace: ws, engine: "claude", actor: "teammate", actorLabel: "Bob" });
    mkdirSync(join(ws, "lib/generated"), { recursive: true });
    writeFileSync(newFile, "class NewFeature {}\n");
    store.recordAfterWrite({ sessionId: "s1", turnId: "t1", filePath: newFile });

    store.captureBeforeWrite({ sessionId: "s1", turnId: "t1", turnIndex: 1, filePath: externalFile, workspace: ws, engine: "claude", actor: "teammate", actorLabel: "Bob" });
    writeFileSync(externalFile, "# Plan v2 by Bob\n");
    store.recordAfterWrite({ sessionId: "s1", turnId: "t1", filePath: externalFile });
    store.recordShellOp({ sessionId: "s1", turnId: "t1", turnIndex: 1, command: "flutter gen-l10n", workspace: ws, engine: "claude" });

    // Negative security test: teammate cannot preview or execute rewind!
    assert.throws(() => store.previewRewind({ sessionId: "s1", targetTurnId: "t1", workspace: ws, actor: "teammate" }), /owner_only_rewind|Only the session owner/);
    await assert.rejects(() => store.executeRewind({ sessionId: "s1", targetTurnId: "t1", workspace: ws, actor: "teammate" }), /Only the session owner/);

    // Preview Turn 1 rewind
    const preview = store.previewRewind({ sessionId: "s1", targetTurnId: "t1", workspace: ws });
    assert.equal(preview.canRestoreFiles, true);
    assert.equal(preview.files.length, 2);
    assert.equal(preview.shellOps.length, 1);
    assert.deepEqual(preview.teammateActors, ["Bob"]);
    assert.ok(preview.files.some((f) => f.outsideWorkspace && f.path.endsWith("Desktop_plan.md")));

    // Execute Rewind to before Turn 1 (code_and_chat) + verify stopLiveSession called!
    let stopped = false;
    const res = await store.executeRewind({
      sessionId: "s1",
      targetTurnId: "t1",
      mode: "code_and_chat",
      workspace: ws,
      conversationFile: convFile,
      stopLiveSession: async () => { stopped = true; },
    });
    assert.equal(stopped, true);
    assert.equal(existsSync(newFile), false, "Newly created file in Turn 1 should be deleted");
    assert.equal(readFileSync(externalFile, "utf8"), "# Plan v1\n", "External file restored");
    assert.equal(readFileSync(join(ws, "app.dart"), "utf8"), "void main() => print('v2_final');\n", "Turn 0 edits preserved");
    const afterTruncLines = readFileSync(convFile, "utf8").trim().split("\n");
    assert.equal(afterTruncLines.length, 3, "Claude JSONL truncated cleanly to end of Turn 0");

    // One-click REDO restores BOTH disk files AND original 6-line JSONL!
    const redoRes = await store.executeRedo({ sessionId: "s1", anchorId: res.anchorId });
    assert.equal(redoRes.chatRestored, true);
    assert.equal(readFileSync(newFile, "utf8"), "class NewFeature {}\n");
    assert.equal(readFileSync(externalFile, "utf8"), "# Plan v2 by Bob\n");
    assert.equal(readFileSync(convFile, "utf8").trim().split("\n").length, 6);

    // Rewind all the way back to before Turn 0 -> app.dart must restore to ORIGINAL 'v1' (write-once proof!)
    await store.executeRewind({ sessionId: "s1", targetTurnId: "t0", mode: "code_only", workspace: ws });
    assert.equal(readFileSync(join(ws, "app.dart"), "utf8"), "void main() => print('v1');\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Stage 1 Rewind: Git branch mismatch block, external conflict protection, >5MB skip, symlink skip, LRU eviction", async () => {
  const root = mkdtempSync(join(tmpdir(), "or-rewind-edge-"));
  const stateDir = join(root, "state");
  const ws = join(root, "repo");
  try {
    initGitRepo(ws);
    const settings = new RewindSettingsService({
      stateDir,
      read: () => ({ agent: { rewind: { enabled: true, maxFileBytes: 100 * 1024, maxTotalBytes: 50 * 1024 * 1024 } } }),
      write: () => {},
    });
    const store = new FileHistoryStore({ stateDir, settingsService: settings });

    // 1. Large file > maxFileBytes skipped safely
    const bigFile = join(ws, "big.bin");
    writeFileSync(bigFile, Buffer.alloc(120 * 1024, 65));
    const bigRes = store.captureBeforeWrite({ sessionId: "s2", turnId: "t0", filePath: bigFile, workspace: ws, engine: "codex" });
    assert.equal(bigRes.recorded, false);
    assert.equal(bigRes.reason, "file_too_large");

    // 2. Symlink skipped safely
    const linkFile = join(ws, "sym.dart");
    symlinkSync(join(ws, "app.dart"), linkFile);
    const symRes = store.captureBeforeWrite({ sessionId: "s2", turnId: "t0", filePath: linkFile, workspace: ws, engine: "codex" });
    assert.equal(symRes.recorded, false);
    assert.equal(symRes.reason, "symlink_skipped");

    // 3. External modification conflict detection (manual IDE edit after agent write)
    store.captureBeforeWrite({ sessionId: "s2", turnId: "t0", filePath: join(ws, "app.dart"), workspace: ws, engine: "codex" });
    writeFileSync(join(ws, "app.dart"), "void main() => print('agent_v2');\n");
    store.recordAfterWrite({ sessionId: "s2", turnId: "t0", filePath: join(ws, "app.dart") });
    // User manually edits app.dart in IDE!
    writeFileSync(join(ws, "app.dart"), "void main() => print('human_manual_edit');\n");

    const prev = store.previewRewind({ sessionId: "s2", targetTurnId: "t0", workspace: ws });
    assert.equal(prev.files[0].externalConflict, true);
    // Refuses silent overwrite!
    await assert.rejects(() => store.executeRewind({ sessionId: "s2", targetTurnId: "t0", mode: "code_only", workspace: ws }), /Unresolved external file conflicts/);
    // Respects 'keep_current' resolution!
    await store.executeRewind({
      sessionId: "s2",
      targetTurnId: "t0",
      mode: "code_only",
      workspace: ws,
      conflictResolutions: { [prev.files[0].path]: "keep_current" },
    });
    assert.equal(readFileSync(join(ws, "app.dart"), "utf8"), "void main() => print('human_manual_edit');\n");

    // 4. Cross-branch hard blocker
    store.captureBeforeWrite({ sessionId: "s3", turnId: "t0", filePath: join(ws, "app.dart"), workspace: ws, engine: "claude" });
    execFileSync("git", ["checkout", "-q", "-b", "feat/other-branch"], { cwd: ws });
    const branchPrev = store.previewRewind({ sessionId: "s3", targetTurnId: "t0", workspace: ws });
    assert.equal(branchPrev.canRestoreFiles, false);
    assert.equal(branchPrev.blockers[0].code, "git_branch_mismatch");

    // 5. LRU Quota eviction protects active sessions and removes old ones
    const lru = store.enforceQuotaLru({ maxTotalBytes: 1, activeSessionIds: new Set(["s3"]) });
    assert.ok(lru.evicted.includes("s2"));
    assert.ok(!lru.evicted.includes("s3"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Stage 1/4 Claude hookServer: PreToolUse supports structured deny with reason", async () => {
  const server = await startClaudeHookServer({
    onPreToolUse: (payload) => {
      if (payload?.tool_input?.file_path?.endsWith("blocked.dart")) {
        return { decision: "deny", reason: "OriginRouter Team Radar collision" };
      }
      return true;
    },
  });
  try {
    const resDeny = await fetch(`http://127.0.0.1:${server.port}/hook/pre-tool-use`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool_name: "Write", tool_input: { file_path: "/tmp/blocked.dart" } }),
    }).then((r) => r.json());
    assert.equal(resDeny.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(resDeny.hookSpecificOutput.permissionDecisionReason, "OriginRouter Team Radar collision");

    const resAllow = await fetch(`http://127.0.0.1:${server.port}/hook/pre-tool-use`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool_name: "Write", tool_input: { file_path: "/tmp/ok.dart" } }),
    }).then((r) => r.json());
    assert.equal(resAllow.hookSpecificOutput.permissionDecision, "allow");
  } finally {
    await server.stop();
  }
});
