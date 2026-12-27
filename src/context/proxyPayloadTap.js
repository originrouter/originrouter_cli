import { readFileSync } from "node:fs";
import { readApiToken } from "../persistence/authToken.js";
import { readDaemonState } from "../persistence/state.js";
import { LOOPBACK_ADDRESSES } from "../local/localApiHttp.js";
import { estimateTokens, redactText, secretValues } from "./tokenEstimator.js";

const endpoints = ["/v1/messages", "/v1/responses", "/v1/chat/completions"];
const snapshots = new Map();
const sessionPattern = /^[a-zA-Z0-9_-]{1,64}$/;

export function summarizeProxyPayload(path, document, headers = {}) {
  const pathname = String(path || "").split("?")[0];
  const endpoint = endpoints.find((value) => pathname === value || pathname === `/coding${value}`);
  if (!endpoint || !document || typeof document !== "object") return null;
  const secrets = secretValues(document, secretValues(headers, secretValues(process.env)));
  const messages = Array.isArray(document.messages) ? document.messages : [];
  let system;
  let dialogue;
  switch (endpoint) {
    case "/v1/messages":
      system = document.system;
      dialogue = messages;
      break;
    case "/v1/responses":
      system = document.instructions;
      dialogue = document.input;
      break;
    case "/v1/chat/completions":
      system = messages.filter((message) => message?.role === "system" || message?.role === "developer").flatMap((message) => message.content || []);
      dialogue = messages.filter((message) => message?.role !== "system" && message?.role !== "developer");
      break;
  }
  const blocks = (Array.isArray(system) ? system : [system]).filter((block) => block != null);
  const tools = Array.isArray(document.tools) ? document.tools : [];
  const toolName = (tool) => String(tool?.name || tool?.function?.name || tool?.type || "");
  const mcpToolDefs = tools.filter((tool) => toolName(tool).startsWith("mcp__"));
  const systemToolDefs = tools.filter((tool) => !toolName(tool).startsWith("mcp__"));
  const toolsSchema = tools.length ? estimateTokens(tools) : 0;
  const mcpWeight = mcpToolDefs.length ? estimateTokens(mcpToolDefs) : 0;
  const systemWeight = systemToolDefs.length ? estimateTokens(systemToolDefs) : 0;
  const mcpTools = mcpWeight > 0 ? Math.round(toolsSchema * mcpWeight / (mcpWeight + systemWeight)) : 0;
  // The local collector accepts text only from this structure, never headers,
  // message content, schemas, or serialized request bodies.
  return {
    capturedAt: new Date().toISOString(),
    endpoint,
    model: redactText(document.model, secrets).slice(0, 191),
    estimatedTokens: {
      systemPrompt: estimateTokens(system),
      toolsSchema,
      systemTools: toolsSchema - mcpTools,
      mcpTools,
      messages: Array.isArray(dialogue) && !dialogue.length ? 0 : estimateTokens(dialogue),
    },
    systemBlocks: blocks.slice(0, 32).map((block, index) => {
      const text = typeof block === "string" ? block : typeof block?.text === "string" ? block.text : "";
      return { index, charCount: text.length, estimatedTokens: estimateTokens(text),
        preview: redactText(text, secrets).slice(0, 500) };
    }),
    toolNames: tools.slice(0, 1024).map((tool) => redactText(toolName(tool), secrets).slice(0, 191)).filter(Boolean),
    messageCount: Array.isArray(dialogue) ? dialogue.length : typeof dialogue === "string" ? 1 : 0,
  };
}

export function saveProxySnapshot(sessionId, data) {
  if (!sessionPattern.test(sessionId || "") || !endpoints.includes(data?.endpoint)) return false;
  const count = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;
  const estimatedTokens = Object.fromEntries(["systemPrompt", "toolsSchema", "messages"]
    .map((key) => [key, count(data.estimatedTokens?.[key])]));
  estimatedTokens.total = Object.values(estimatedTokens).reduce((sum, value) => sum + value, 0);
  const { systemTools, mcpTools } = data.estimatedTokens ?? {};
  if (Number.isSafeInteger(systemTools) && systemTools >= 0 &&
      Number.isSafeInteger(mcpTools) && mcpTools >= 0 && systemTools + mcpTools === estimatedTokens.toolsSchema) {
    Object.assign(estimatedTokens, { systemTools, mcpTools });
  }
  const text = (value, size) => redactText(value).slice(0, size);
  const capturedAt = typeof data.capturedAt === "string" ? Date.parse(data.capturedAt) : NaN;
  if (!Number.isFinite(capturedAt)) return false;
  if (Date.parse(snapshots.get(sessionId)?.wireSummary.capturedAt) > capturedAt) return true;
  snapshots.delete(sessionId);
  snapshots.set(sessionId, {
    wireSummary: { available: true, source: "originrouter_proxy", endpoint: data.endpoint,
      capturedAt: new Date(capturedAt).toISOString(), estimatedTokens },
    wirePayloadPreview: {
      available: true, endpoint: data.endpoint, redacted: true,
      model: text(data.model, 191), messageCount: count(data.messageCount),
      systemBlocks: Array.isArray(data.systemBlocks) ? data.systemBlocks.slice(0, 32).map((block, index) => ({
        index, charCount: count(block?.charCount), estimatedTokens: count(block?.estimatedTokens),
        preview: text(block?.preview, 500),
      })) : [],
      toolNames: Array.isArray(data.toolNames) ? data.toolNames.slice(0, 1024).map((name) => text(name, 191)).filter(Boolean) : [],
    },
  });
  if (snapshots.size > 64) snapshots.delete(snapshots.keys().next().value);
  return true;
}

export function getProxySnapshot(sessionId) {
  return snapshots.get(sessionId);
}

export function clearProxySnapshot(sessionId) {
  snapshots.delete(sessionId);
}

export function publishProxySnapshot(stateDir, sessionId, path, body, headers) {
  if (!sessionPattern.test(sessionId || "")) return;
  try {
    const document = Buffer.isBuffer(body) ? JSON.parse(body.toString("utf8")) : body;
    const summary = summarizeProxyPayload(path, document, headers);
    if (!summary) return;
    const state = readDaemonState(stateDir);
    const base = new URL(state?.localApiBaseUrl);
    if (base.protocol !== "http:" || !LOOPBACK_ADDRESSES.has(base.hostname.replace(/^\[|\]$/g, ""))) return;
    const token = state.localApiTokenPath ? readFileSync(state.localApiTokenPath, "utf8").trim() : readApiToken(stateDir);
    if (!token) return;
    void fetch(new URL("/agent/local/context/wire-snapshot", base), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(1000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId, summary }),
    }).then((response) => response.body?.cancel()).catch(() => {});
  } catch {
    // Context collection is best effort and independent of the model request.
  }
}
