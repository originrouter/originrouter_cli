import { isAllowedConversationFile } from "./fileHistoryStore.js";

/**
 * Resolve the native `.jsonl` transcript for a session from CLI-local state.
 *
 * The App does not hold — and must never send — a filesystem path. The CLI
 * knows the session's transcript through the live registry row or the agent
 * catalog's conversation locator. A resolved path that is not inside the
 * allowed Claude/Codex session directories is treated as unresolved.
 */
export function resolveSessionConversationFile(ctx, sessionId) {
  const id = String(sessionId || "").trim();
  if (!id) return "";
  let candidate = "";
  try {
    candidate = String(ctx?.externalAgentRegistry?.transcriptPathForSession?.(id) || "").trim();
  } catch {
    candidate = "";
  }
  if (!candidate) {
    try {
      const conversation = ctx?.agentCatalog?.getConversation?.(id);
      const conversationId = conversation?.conversation_id || id;
      candidate = String(ctx?.agentCatalog?.getConversationTranscriptLocator?.(conversationId) || "").trim();
    } catch {
      candidate = "";
    }
  }
  if (candidate && isAllowedConversationFile(candidate)) return candidate;
  return "";
}

/**
 * Engine of the session, from the registry row or the catalog conversation.
 * Used to decide whether a missing transcript means "chat rewind unsupported"
 * for engines that would otherwise support it.
 */
export function sessionEngineFor(ctx, sessionId) {
  const id = String(sessionId || "").trim();
  if (!id) return "";
  try {
    const live = ctx?.externalAgentRegistry?.sessionFacts?.(id);
    if (live?.agent) return String(live.agent);
  } catch {}
  try {
    const conversation = ctx?.agentCatalog?.getConversation?.(id);
    if (conversation?.agent_type) return String(conversation.agent_type);
  } catch {}
  return "";
}
