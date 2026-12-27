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
  for (const key of ["file_path", "path", "TargetFile", "notebook_path", "target_file"]) {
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

export function createTurnRewindHookObserver({
  fileHistoryStore,
  sessionId,
  workspace = "",
  engine = "",
  turnIdProvider = () => "turn_0",
  turnIndexProvider = () => 0,
  actorProvider = () => ({ actor: "owner", actorLabel: null }),
}) {
  if (!fileHistoryStore || !sessionId) {
    return {
      onPreToolUse: () => {},
      onPostToolUse: () => {},
      onCodexFileChange: () => {},
    };
  }

  return {
    onPreToolUse(payload) {
      try {
        const toolName = String(payload?.tool_name || payload?.toolName || payload?.toolCall?.name || "");
        const toolInput = payload?.tool_input || payload?.toolInput || payload?.toolCall?.arguments || {};
        const turnId = String(turnIdProvider() || "turn_0");
        const turnIndex = turnIndexProvider();
        const { actor, actorLabel } = actorProvider() || { actor: "owner", actorLabel: null };

        if (SHELL_TOOLS.has(toolName)) {
          const cmd = toolInput?.command || toolInput?.CommandLine || toolInput?.cmd || "";
          if (cmd) {
            fileHistoryStore.recordShellOp({ sessionId, turnId, turnIndex, command: String(cmd), cwd: workspace, workspace, engine });
          }
          return;
        }
        if (CLAUDE_WRITE_TOOLS.has(toolName) || AGY_WRITE_TOOLS.has(toolName)) {
          for (const filePath of extractTargetPaths(toolName, toolInput)) {
            fileHistoryStore.captureBeforeWrite({
              sessionId, turnId, turnIndex, filePath, workspace, engine, actor, actorLabel,
            });
          }
        }
      } catch {
        // Capture errors must never break agent tool execution.
      }
    },

    onPostToolUse(payload) {
      try {
        const toolName = String(payload?.tool_name || payload?.toolName || payload?.toolCall?.name || "");
        const toolInput = payload?.tool_input || payload?.toolInput || payload?.toolCall?.arguments || {};
        if (!CLAUDE_WRITE_TOOLS.has(toolName) && !AGY_WRITE_TOOLS.has(toolName)) return;
        const turnId = String(turnIdProvider() || "turn_0");
        for (const filePath of extractTargetPaths(toolName, toolInput)) {
          fileHistoryStore.recordAfterWrite({ sessionId, turnId, filePath });
        }
      } catch {}
    },

    onCodexFileChange(fileChanges, { phase = "before" } = {}) {
      try {
        const turnId = String(turnIdProvider() || "turn_0");
        const turnIndex = turnIndexProvider();
        const { actor, actorLabel } = actorProvider() || { actor: "owner", actorLabel: null };
        const items = Array.isArray(fileChanges)
          ? fileChanges
          : (fileChanges && typeof fileChanges === "object" ? Object.keys(fileChanges) : []);
        for (const entry of items) {
          const filePath = typeof entry === "string" ? entry : (entry?.path || entry?.file_path || "");
          if (!filePath) continue;
          if (phase === "before") {
            fileHistoryStore.captureBeforeWrite({
              sessionId, turnId, turnIndex, filePath, workspace, engine: engine || "codex", actor, actorLabel,
            });
          } else {
            fileHistoryStore.recordAfterWrite({ sessionId, turnId, filePath });
          }
        }
      } catch {}
    },
  };
}
