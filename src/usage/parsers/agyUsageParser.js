import { tokens, totalInput } from "../usageTypes.js";

const running = new Set(["RUNNING", "PENDING", "GENERATING", "IN_PROGRESS"]);

export function parseAgyUsage(row, state, { usage, tool, turn, compact }) {
  if (running.has(row.status) || !Number.isInteger(row.step_index)) return;
  const step = String(row.step_index);
  if (row.type === "USER_INPUT") turn(step);
  if (row.type === "CHECKPOINT" && row.source === "SYSTEM" &&
      typeof row.content === "string" && row.content.startsWith("# Resuming from a compaction")) compact(step);
  if (row.type !== "PLANNER_RESPONSE") return;
  for (const [index] of (Array.isArray(row.tool_calls) ? row.tool_calls : []).entries()) {
    tool(`${step}:${index}`);
  }
  const values = tokens({
    uncachedInputTokens: row.input_tokens,
    cacheReadTokens: row.cache_read_tokens,
    outputTokens: row.output_tokens,
  });
  if (values.totalTokens === 0) return;
  usage(step, row.model, values);
  if (row.step_index >= (state.contextStep ?? -1)) {
    state.contextStep = row.step_index;
    state.meta.contextUsedTokens = totalInput(values);
    state.meta.lastUncachedInputTokens = values.uncachedInputTokens;
    state.meta.lastCacheReadTokens = values.cacheReadTokens;
    state.meta.lastCacheWriteTokens = 0;
    state.meta.latestRawModel = row.model || state.meta.latestRawModel;
  }
}
