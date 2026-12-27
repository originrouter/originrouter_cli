import { basename, isAbsolute, relative, resolve, sep } from "node:path";

import { knownCount } from "../usage/usageTypes.js";
import { redactText, secretValues } from "./tokenEstimator.js";

export function sanitizeContextUsage(raw, { cwd } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const totalTokens = knownCount(raw.totalTokens);
  const maxTokens = knownCount(raw.maxTokens) || null;
  if (totalTokens == null && maxTokens == null && !Array.isArray(raw.categories)) return null;

  const secrets = secretValues(process.env);
  const text = (value) => redactText(value, secrets).slice(0, 160);
  const rows = (value, limit, map) => Array.isArray(value)
    ? value.slice(0, limit).filter((row) => row && typeof row === "object").map(map)
    : [];
  const namedTokens = (row) => ({ name: text(row.name), tokens: knownCount(row.tokens) });
  const path = (value) => {
    if (typeof value !== "string" || !value) return "";
    const short = cwd ? relative(cwd, isAbsolute(value) ? value : resolve(cwd, value)) : "";
    const inside = short && !isAbsolute(short) && short !== ".." && !short.startsWith(`..${sep}`);
    return text(inside ? short : basename(value));
  };
  const counts = (source, fields) => Object.fromEntries(fields.map(([key, field = key]) =>
    [key, knownCount(source?.[field])]));
  const apiUsage = counts(raw.apiUsage, [
    ["cacheReadTokens", "cache_read_input_tokens"],
    ["uncachedInputTokens", "input_tokens"],
    ["cacheWriteTokens", "cache_creation_input_tokens"],
  ]);
  const messages = raw.messageBreakdown;
  return {
    available: true, source: "claude_sdk", capturedAt: new Date().toISOString(),
    model: text(raw.model), totalTokens, maxTokens,
    autoCompactThreshold: knownCount(raw.autoCompactThreshold),
    isAutoCompactEnabled: raw.isAutoCompactEnabled === true,
    apiUsage: Object.values(apiUsage).some((value) => value != null) ? apiUsage : null,
    categories: rows(raw.categories, 24, namedTokens),
    details: {
      messages: messages ? {
        ...counts(messages, ["userMessageTokens", "assistantMessageTokens", "toolCallTokens", "toolResultTokens",
          "attachmentTokens", "redirectedContextTokens", "unattributedTokens"].map((name) => [name])),
        toolCallsByType: rows(messages.toolCallsByType, 24, (row) => ({
          name: text(row.name), callTokens: knownCount(row.callTokens), resultTokens: knownCount(row.resultTokens),
        })),
        attachmentsByType: rows(messages.attachmentsByType, 24, namedTokens),
      } : null,
      memoryFiles: rows(raw.memoryFiles, 32, (row) => ({
        path: path(row.path), type: text(row.type), tokens: knownCount(row.tokens),
      })),
      skills: rows(raw.skills?.skillFrontmatter, 64, (row) => ({ ...namedTokens(row), source: text(row.source) })),
      mcpTools: rows(raw.mcpTools, 64, (row) => ({
        ...namedTokens(row), serverName: text(row.serverName),
        ...(typeof row.isLoaded === "boolean" ? { isLoaded: row.isLoaded } : {}),
      })),
    },
  };
}

export async function waitForContextUsage(publish, timeoutMs = 400) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(publish).catch(() => {}),
      new Promise((done) => { timer = setTimeout(done, timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
