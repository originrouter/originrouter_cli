import { count, knownCount, tokens } from "../usageTypes.js";

const cumulativeFields = ["input_tokens", "cached_input_tokens", "output_tokens", "total_tokens"];
const allFields = [...cumulativeFields, "cache_write_input_tokens", "reasoning_output_tokens"];

export function codexTokens(raw) {
  const input = count(raw.input_tokens);
  const cacheReadTokens = Math.min(input, count(raw.cached_input_tokens));
  return tokens({
    uncachedInputTokens: input - cacheReadTokens,
    cacheReadTokens,
    cacheWriteTokens: raw.cache_write_input_tokens,
    outputTokens: raw.output_tokens,
    reasoningTokens: raw.reasoning_output_tokens,
  });
}

export function parseCodexUsage(row, state, { usage, tool, turn, compact, lineIndex }) {
  const p = row.payload;
  if (!p || typeof p !== "object") return;
  const meta = state.meta;
  switch (row.type) {
    case "session_meta":
      if (typeof p.id === "string" && p.id) meta.nativeSessionId = p.id;
      meta.workspacePath = p.cwd || meta.workspacePath;
      meta.parentSessionId = p.source?.subagent?.thread_spawn?.parent_thread_id || meta.parentSessionId;
      return;
    case "turn_context":
      state.currentModel = p.model || state.currentModel;
      meta.latestRawModel = state.currentModel;
      meta.workspacePath = p.cwd || meta.workspacePath;
      state.turnId = p.turn_id || null;
      return;
    case "compacted":
      compact(p.compaction_id || row.uuid);
      return;
    case "response_item":
      if (["function_call", "custom_tool_call", "local_shell_call", "web_search_call"].includes(p.type)) {
        tool(p.call_id || p.id);
      }
      return;
    case "event_msg":
      break;
    default:
      return;
  }
  if (p.type === "task_started") {
    state.turnId = p.turn_id || null;
    turn(p.turn_id);
  }
  if (p.type === "context_compacted" || p.type === "ContextCompaction") compact(p.compaction_id || row.uuid);
  const info = p.type === "token_count" ? p.info : null;
  const cumulative = info?.total_token_usage;
  const last = info?.last_token_usage;
  if (!cumulative && !last) return;
  const prev = state.prevTotal;
  const cur = cumulative && Object.fromEntries(allFields.map((key) => [key, count(cumulative[key])]));
  if (cur && prev && cumulativeFields.every((key) => cur[key] === prev[key])) return;
  let delta = last;
  if (cur) {
    if (!prev) delta = cur;
    else if (allFields.every((key) => cur[key] >= prev[key])) {
      delta = Object.fromEntries(allFields.map((key) => [key, Math.max(0, cur[key] - prev[key])]));
    }
    state.prevTotal = cur;
  }
  if (!delta) return;
  usage(`tc:${lineIndex}`, state.currentModel, codexTokens(delta));
  if (knownCount(last?.input_tokens) !== null) {
    const lastTokens = codexTokens(last);
    meta.contextUsedTokens = last.input_tokens;
    meta.lastUncachedInputTokens = lastTokens.uncachedInputTokens;
    meta.lastCacheReadTokens = lastTokens.cacheReadTokens;
    meta.lastCacheWriteTokens = lastTokens.cacheWriteTokens;
  }
  meta.contextWindowTokens = knownCount(info.model_context_window);
}
