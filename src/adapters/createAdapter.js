import { TerminalAdapter } from "./terminalAdapter.js";
import { ClaudeAdapter } from "./claudeAdapter.js";
import { CodexAdapter } from "./codexAdapter.js";
import { AgyAdapter } from "./agyAdapter.js";
import { AgyAcpAdapter } from "./agyAcpAdapter.js";
import { ensureStateDir } from "../persistence/state.js";
import { RewindSettingsService } from "../rewind/rewindSettings.js";
import { FileHistoryStore } from "../rewind/fileHistoryStore.js";
import { createTurnRewindHookObserver } from "../rewind/turnRewindHooks.js";

function createDefaultRewindObserver({ engine, cwd, sessionId = null, adapter = null }) {
  try {
    const stateDir = ensureStateDir();
    const settingsService = new RewindSettingsService({ stateDir });
    const store = new FileHistoryStore({ stateDir, settingsService });
    // The observer reads the live session id, turn id and turn index from the
    // adapter on every hook call. A static sessionId at construction time left
    // the store keyed under the wrong session (or no session at all), and a
    // fixed turnId/turnIndex collapsed every turn into `turn_0`.
    return createTurnRewindHookObserver({
      fileHistoryStore: store,
      sessionId: () => adapter?.sessionId || adapter?.nativeSessionId
        || (typeof sessionId === "function" ? sessionId() : sessionId) || "",
      engine,
      workspace: () => adapter?.cwd || cwd,
      turnIdProvider: () => adapter?.currentRewindTurnId?.() || "turn_0",
      turnIndexProvider: () => adapter?.currentRewindTurnIndex?.() ?? 0,
      messageIdProvider: () => adapter?.currentRewindMessageId?.() ?? null,
    });
  } catch {
    return null;
  }
}

export function createAdapter({ agent, command, args = [], cwd, nativeConfig = false, runtime = null, rewindObserver = null, repoRadar = null, sessionId = null }) {
  if (agent === 'agy') {
    const adapter = runtime === 'agy-acp' ? new AgyAcpAdapter({ args, cwd }) : new AgyAdapter({ args, cwd });
    adapter.rewindObserver = rewindObserver || createDefaultRewindObserver({ engine: "agy", cwd, sessionId: sessionId || adapter.sessionId, adapter });
    if (repoRadar) adapter.repoRadar = repoRadar;
    return adapter;
  }
  if (agent === "claude" || command === "claude") {
    const adapter = new ClaudeAdapter({ args, cwd });
    adapter.rewindObserver = rewindObserver || createDefaultRewindObserver({ engine: "claude", cwd, sessionId: sessionId || adapter.sessionId, adapter });
    if (repoRadar) adapter.repoRadar = repoRadar;
    return adapter;
  }
  // Managed Codex sessions use runtime/codexAppServerSession.js. This
  // factory is the explicit terminal path and must not start a second,
  // unrelated app-server alongside the TUI.
  if (agent === "codex" || command === "codex") {
    const adapter = new CodexAdapter({
      args,
      cwd,
      nativeConfig,
    });
    adapter.rewindObserver = rewindObserver || createDefaultRewindObserver({ engine: "codex", cwd, sessionId: sessionId || adapter.sessionId, adapter });
    if (repoRadar) adapter.repoRadar = repoRadar;
    return adapter;
  }
  return new TerminalAdapter({ command, args });
}
