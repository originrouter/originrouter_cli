import { tokens, totalInput } from "../usageTypes.js";

export function parseClaudeUsage(row, state, { usage, tool, turn, compact }) {
  const meta = state.meta;
  if (typeof row.cwd === "string" && row.cwd) meta.workspacePath = row.cwd;
  const title = row.customTitle || row.aiTitle || row.summary;
  if (typeof title === "string" && title.trim()) meta.title = title.trim();
  if (row.type === "system" && row.subtype === "compact_boundary") compact(row.uuid);
  if (row.type === "user" && !row.isMeta && !row.isSidechain &&
      (typeof row.message?.content === "string" ||
       row.message?.content?.some?.((block) => block.type === "text" || block.type === "image"))) {
    turn(row.promptId || row.uuid);
  }
  if (row.type !== "assistant" || !row.message) return;
  const message = row.message;
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (block.type === "tool_use") tool(block.id);
  }
  const raw = message.usage;
  if (!raw || typeof raw !== "object") return;
  const values = tokens({
    uncachedInputTokens: raw.input_tokens,
    cacheReadTokens: raw.cache_read_input_tokens,
    cacheWriteTokens: raw.cache_creation_input_tokens,
    cacheWrite5mTokens: raw.cache_creation?.ephemeral_5m_input_tokens,
    cacheWrite1hTokens: raw.cache_creation?.ephemeral_1h_input_tokens,
    outputTokens: raw.output_tokens,
    reasoningTokens: raw.output_tokens_details?.thinking_tokens,
  });
  if (message.model === "<synthetic>" && values.totalTokens === 0) return;
  const id = message.id || row.requestId || row.uuid;
  if (!id) return;
  usage(id, message.model, values);
  if (!row.isSidechain) {
    meta.contextUsedTokens = totalInput(values);
    meta.lastUncachedInputTokens = values.uncachedInputTokens;
    meta.lastCacheReadTokens = values.cacheReadTokens;
    meta.lastCacheWriteTokens = values.cacheWriteTokens;
    meta.latestRawModel = message.model || meta.latestRawModel;
  }
}
