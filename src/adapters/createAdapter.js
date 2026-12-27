import { TerminalAdapter } from "./terminalAdapter.js";
import { ClaudeAdapter } from "./claudeAdapter.js";
import { CodexAdapter } from "./codexAdapter.js";
import { AgyAdapter } from "./agyAdapter.js";
import { AgyAcpAdapter } from "./agyAcpAdapter.js";
import { ensureStateDir } from "../persistence/state.js";
import { RewindSettingsService } from "../rewind/rewindSettings.js";
import { FileHistoryStore } from "../rewind/fileHistoryStore.js";
import { createTurnRewindHookObserver } from "../rewind/turnRewindHooks.js";

function createDefaultRewindObserver({ engine, cwd }) {
  try {
    const stateDir = ensureStateDir();
    const settingsService = new RewindSettingsService({ stateDir });
    const store = new FileHistoryStore({ stateDir, settingsService });
    return createTurnRewindHookObserver({ store, engine, workspace: cwd });
  } catch {
    return null;
  }
}

export function createAdapter({ agent, command, args = [], cwd, nativeConfig = false, runtime = null, rewindObserver = null, repoRadar = null }) {
  if (agent === 'agy') {
    const adapter = runtime === 'agy-acp' ? new AgyAcpAdapter({ args, cwd }) : new AgyAdapter({ args, cwd });
    adapter.rewindObserver = rewindObserver || createDefaultRewindObserver({ engine: "agy", cwd });
    if (repoRadar) adapter.repoRadar = repoRadar;
    return adapter;
  }
  if (agent === "claude" || command === "claude") {
    const adapter = new ClaudeAdapter({ args, cwd });
    adapter.rewindObserver = rewindObserver || createDefaultRewindObserver({ engine: "claude", cwd });
    if (repoRadar) adapter.repoRadar = repoRadar;
    return adapter;
  }
  // Managed Codex sessions use runtime/codexAppServerSession.js. This
  // factory is the explicit terminal path and must not start a second,
  // unrelated app-server alongside the TUI.
  if (agent === "codex" || command === "codex") {
    return new CodexAdapter({
      args,
      cwd,
      nativeConfig,
    });
  }
  return new TerminalAdapter({ command, args });
}
