/**
 * Unified PreToolUse / PostToolUse / Codex fileChange capture helper
 * for Claude Code, OpenAI Codex CLI, and Antigravity (agy).
 */
const CLAUDE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const AGY_WRITE_TOOLS = new Set(["write_file", "edit_file", "replace_file_content", "multi_replace_file_content", "write_to_file"]);
const SHELL_TOOLS = new Set(["Bash", "run_command", "shell", "exec_command"]);

function extractTargetPaths(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== "object") return [];
  const paths = [];
  for (const key of ["file_path", "path", "Path", "TargetFile", "notebook_path", "target_file"]) {
    const val = toolInput[key];
    if (typeof val === "string" && val.trim()) paths.push(val.trim());
  }
  if (Array.isArray(toolInput.edits)) {
    for (const e of toolInput.edits) {
      if (typeof e?.file_path === "string" && e.file_path.trim()) paths.push(e.file_path.trim());
    }
  }
  return [...new Set(paths)];
}

function toolInputFor(payload) {
  return payload?.tool_input
    || payload?.toolInput
    || payload?.toolCall?.arguments
    || payload?.toolCall?.args
    || payload?.toolCall?.rawInput
    || {};
}

export function normalizeCodexFileChanges(value) {
  // Older callers wrapped the changes alongside session metadata. The
  // observer owns that context, so only the inner file changes belong here.
  const changes = Array.isArray(value?.fileChanges) ||
    (typeof value?.sessionId === "string" && Object.hasOwn(value, "fileChanges"))
    ? value.fileChanges
    : value;
  if (Array.isArray(changes)) return changes;
  if (!changes || typeof changes !== "object") return [];
  return Object.entries(changes).map(([path, change]) => ({
    path,
    ...(change && typeof change === "object" ? change : {}),
  }));
}

export function createTurnRewindHookObserver({
  fileHistoryStore = null,
  // Earlier call sites passed `store`, which silently produced a no-op
  // observer because this function destructured `fileHistoryStore`.
  store = null,
  sessionId = null,
  workspace = "",
  engine = "",
  turnIdProvider = () => "turn_0",
  turnIndexProvider = () => 0,
  messageIdProvider = () => null,
  actorProvider = () => ({ actor: "owner", actorLabel: null }),
}) {
  const historyStore = fileHistoryStore || store;
  const resolveSessionId = () => String((typeof sessionId === "function" ? sessionId() : sessionId) || "").trim();
  const resolveWorkspace = () => {
    const value = typeof workspace === "function" ? workspace() : workspace;
    return typeof value === "string" ? value : "";
  };
  if (!historyStore) {
    return {
      onPreToolUse: () => {},
      onPostToolUse: () => {},
      onCodexFileChange: () => {},
    };
  }

  const currentTurnId = () => String(turnIdProvider() || "turn_0");
  const currentTurnIndex = () => {
    const index = turnIndexProvider();
    return Number.isInteger(index) ? index : 0;
  };
  const currentMessageId = () => {
    const value = messageIdProvider();
    return typeof value === "string" && value.trim() ? value.trim() : null;
  };
  const turnFields = () => ({
    turnId: currentTurnId(),
    turnIndex: currentTurnIndex(),
    messageId: currentMessageId(),
  });

  return {
    onPreToolUse(payload) {
      try {
        const sid = resolveSessionId();
        if (!sid) return;
        const toolName = String(payload?.tool_name || payload?.toolName || payload?.toolCall?.name || "");
        const toolInput = toolInputFor(payload);
        const { actor, actorLabel } = actorProvider() || { actor: "owner", actorLabel: null };
        const { turnId, turnIndex, messageId } = turnFields();
        const ws = resolveWorkspace();

        if (SHELL_TOOLS.has(toolName)) {
          const cmd = toolInput?.command || toolInput?.CommandLine || toolInput?.cmd || "";
          if (cmd) {
            historyStore.recordShellOp({ sessionId: sid, turnId, turnIndex, command: String(cmd), cwd: ws, workspace: ws, engine });
          }
          return;
        }
        if (CLAUDE_WRITE_TOOLS.has(toolName) || AGY_WRITE_TOOLS.has(toolName)) {
          for (const filePath of extractTargetPaths(toolName, toolInput)) {
            historyStore.captureBeforeWrite({
              sessionId: sid, turnId, turnIndex, messageId, filePath, workspace: ws, engine, actor, actorLabel,
            });
          }
        }
      } catch {
        // Capture errors must never break agent tool execution.
      }
    },

    onPostToolUse(payload) {
      try {
        const sid = resolveSessionId();
        if (!sid) return;
        const toolName = String(payload?.tool_name || payload?.toolName || payload?.toolCall?.name || "");
        const toolInput = toolInputFor(payload);
        if (!CLAUDE_WRITE_TOOLS.has(toolName) && !AGY_WRITE_TOOLS.has(toolName)) return;
        const { turnId } = turnFields();
        const ws = resolveWorkspace();
        for (const filePath of extractTargetPaths(toolName, toolInput)) {
          historyStore.recordAfterWrite({ sessionId: sid, turnId, filePath, workspace: ws });
        }
      } catch {}
    },

    onCodexFileChange(fileChanges, { phase = "before" } = {}) {
      try {
        const sid = resolveSessionId();
        if (!sid) return;
        const { actor, actorLabel } = actorProvider() || { actor: "owner", actorLabel: null };
        const { turnId, turnIndex, messageId } = turnFields();
        const ws = resolveWorkspace();
        for (const entry of normalizeCodexFileChanges(fileChanges)) {
          const filePath = typeof entry === "string" ? entry : (entry?.path || entry?.file_path || "");
          if (!filePath) continue;
          if (phase === "before") {
            historyStore.captureBeforeWrite({
              sessionId: sid, turnId, turnIndex, messageId, filePath, workspace: ws, engine: engine || "codex", actor, actorLabel,
            });
          } else {
            historyStore.recordAfterWrite({ sessionId: sid, turnId, filePath, workspace: ws });
          }
        }
      } catch {}
    },
  };
}
