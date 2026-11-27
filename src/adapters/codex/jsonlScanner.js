import { completeJsonlChunk } from "../../utils/jsonl.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { displaySafeToolInput } from "../../runtime/displaySafeToolInput.js";
import { mapCodexAssistantText } from "./eventMapper.js";

function sessionsRoot() {
  return process.env.CODEX_HOME
    ? join(process.env.CODEX_HOME, "sessions")
    : join(homedir(), ".codex", "sessions");
}

function dateParts(now = new Date()) {
  return [
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ];
}

function eventId(raw, lineIndex, suffix = "") {
  return `codex_${createHash("sha256")
    .update(`${raw.timestamp || ""}\0${lineIndex}\0${suffix}`)
    .digest("hex")
    .slice(0, 24)}`;
}

export function mapCodexJsonLine(line, lineIndex = 0) {
  let raw;
  try {
    raw = JSON.parse(line);
  } catch {
    return [];
  }
  const payload = raw?.payload || {};
  const createdAt = raw?.timestamp || null;
  const base = { provider: "codex", createdAt };
  if (raw.type === "session_meta") {
    return [{
      ...base,
      type: "agent.session.start",
      eventId: eventId(raw, lineIndex, "session"),
      // New rollouts share session_id across the tree; id identifies this thread.
      sessionId: payload.id || payload.session_id,
      transcriptPath: payload.transcript_path || null,
      cwd: payload.cwd,
    }];
  }
  if (raw.type === "event_msg") {
    // Current rollouts store visible messages as completed items. Reading generic
    // response_item messages would also publish injected environment instructions.
    const item = payload.type === "item_completed" ? payload.item : null;
    const itemText = () => (Array.isArray(item?.content) ? item.content : [])
      .filter(part => part?.type === "text" || part?.type === "Text").map(part => part.text).join("\n");
    if (payload.type === "user_message" || item?.type === "UserMessage") {
      return [{ ...base, type: "user.text", text: String(item ? itemText() : payload.message || "").trim(), eventId: eventId(raw, lineIndex, "user") }];
    }
    if (payload.type === "agent_message" || item?.type === "AgentMessage") {
      return mapCodexAssistantText(item ? itemText() : payload.message).map((event) => ({
        ...base,
        ...event,
        eventId: eventId(raw, lineIndex, event.type === "agent.thinking" ? "thinking" : "assistant"),
      }));
    }
    if (payload.type === "task_started") {
      return [{ ...base, type: "agent.task.started", id: payload.turn_id, eventId: eventId(raw, lineIndex, "turn-start") }];
    }
    if (payload.type === "task_complete") {
      return [{ ...base, type: "agent.task.complete", id: payload.turn_id, status: "complete", eventId: eventId(raw, lineIndex, "turn-complete") }];
    }
    if (payload.type === "turn_aborted") {
      return [{ ...base, type: "agent.task.aborted", id: payload.turn_id, reason: payload.reason, eventId: eventId(raw, lineIndex, "turn-aborted") }];
    }
    if (payload.type === "token_count") {
      return [{ ...base, type: "token_count", info: payload.info || {}, eventId: eventId(raw, lineIndex, "tokens") }];
    }
    if (payload.type === "thread_settings_applied") {
      const settings = payload.thread_settings || {};
      return [{
        ...base,
        type: "agent.activity",
        activity: "settings_applied",
        summary: "Codex session settings updated",
        metadata: {
          model: String(settings.model || "").slice(0, 128),
          model_provider_id: String(settings.model_provider_id || "").slice(0, 64),
          approval_policy: String(settings.approval_policy || "").slice(0, 64),
          reasoning_effort: String(settings.reasoning_effort || "").slice(0, 32),
          personality: String(settings.personality || "").slice(0, 32),
          collaboration_mode: String(settings.collaboration_mode?.mode || "").slice(0, 32),
          cwd: String(settings.cwd || "").slice(0, 1024),
          permission_profile: String(settings.permission_profile?.type || "").slice(0, 32),
        },
        eventId: eventId(raw, lineIndex, "settings"),
      }];
    }
    if (payload.type === "context_compacted") {
      return [{
        ...base,
        type: "agent.activity",
        activity: "context_compacted",
        summary: "Codex compacted the conversation context",
        metadata: {},
        eventId: eventId(raw, lineIndex, "context-compacted"),
      }];
    }
    if (payload.type === "thread_rolled_back") {
      return [{
        ...base,
        type: "agent.activity",
        activity: "thread_rolled_back",
        summary: "Codex rolled back recent conversation turns",
        metadata: { num_turns: Number(payload.num_turns || 0) },
        eventId: eventId(raw, lineIndex, "thread-rolled-back"),
      }];
    }
    if (payload.type === "thread_goal_updated") {
      return [{
        ...base,
        type: "agent.activity",
        activity: "goal",
        summary: "Codex goal updated",
        metadata: {
          status: String(payload.status || payload.goal?.status || "").slice(0, 32),
          tokens_used: Number(payload.tokens_used || payload.goal?.tokens_used || 0),
          token_budget: Number(payload.token_budget || payload.goal?.token_budget || 0),
        },
        eventId: eventId(raw, lineIndex, "goal"),
      }];
    }
    if (payload.type === "patch_apply_end") {
      return [{
        ...base,
        type: "agent.tool_call.end",
        callId: payload.call_id,
        tool: "patch",
        content: payload.stdout || payload.stderr || "",
        isError: payload.success === false,
        eventId: eventId(raw, lineIndex, "patch-end"),
      }];
    }
  }
  if (raw.type === "response_item") {
    if (payload.type === "reasoning") {
      const summary = (Array.isArray(payload.summary) ? payload.summary : [])
        .map((item) => typeof item === "string" ? item : item?.text)
        .filter(Boolean)
        .join("\n")
        .trim();
      return summary ? [{
        ...base,
        type: "agent.thinking",
        text: summary.slice(0, 16_384),
        eventId: eventId(raw, lineIndex, "reasoning"),
      }] : [];
    }
    if (payload.type === "web_search_call") {
      const action = payload.action || {};
      return [{
        ...base,
        type: "agent.tool_call.end",
        tool: "WebSearch",
        callId: payload.id || `web-search-${lineIndex}`,
        summary: action.type === "open_page"
          ? "Codex opened a web page"
          : action.type === "find_in_page"
            ? "Codex searched within a web page"
            : "Codex searched the web",
        input: displaySafeToolInput({
          action: String(action.type || "search").slice(0, 32),
          query: action.query,
          pattern: action.pattern,
          url: action.url,
        }),
        content: String(payload.status || "completed").slice(0, 128),
        isError: payload.status === "failed",
        eventId: eventId(raw, lineIndex, "web-search"),
      }];
    }
    if (payload.type === "image_generation_call") {
      return [{
        ...base,
        type: "agent.tool_call.end",
        tool: "ImageGeneration",
        callId: payload.id || `image-generation-${lineIndex}`,
        summary: "Codex image generation updated",
        content: String(payload.status || "completed").slice(0, 32),
        isError: payload.status === "failed",
        eventId: eventId(raw, lineIndex, "image-generation"),
      }];
    }
    if (payload.type === "custom_tool_call" || payload.type === "function_call") {
      return [{
        ...base,
        type: "agent.tool_call.start",
        callId: payload.call_id || payload.id,
        tool: payload.name || "tool",
        input: displaySafeToolInput(payload.input || payload.arguments || {}),
        eventId: eventId(raw, lineIndex, "tool-start"),
      }];
    }
    if (payload.type === "custom_tool_call_output" || payload.type === "function_call_output") {
      return [{
        ...base,
        type: "agent.tool_call.end",
        callId: payload.call_id,
        content: payload.output || "",
        eventId: eventId(raw, lineIndex, "tool-end"),
      }];
    }
  }
  return [];
}

function sessionMeta(path) {
  try {
    const first = readFileSync(path, "utf8").split("\n", 1)[0];
    const raw = JSON.parse(first);
    return raw?.type === "session_meta" ? raw.payload || {} : {};
  } catch {
    return {};
  }
}

export function findCodexTranscript({
  cwd,
  startedAt,
  sessionId = null,
  originators = ["codex-tui", "codex_exec"],
}) {
  const candidates = [];
  for (const offset of [0, -1]) {
    const date = new Date(Date.now() + offset * 24 * 60 * 60 * 1000);
    const dir = join(sessionsRoot(), ...dateParts(date));
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(dir, name);
      try {
        const stat = statSync(path);
        if (stat.birthtimeMs < startedAt - 5000) continue;
        if (stat.mtimeMs < startedAt - 5000) continue;
        const meta = sessionMeta(path);
        if (String(meta.cwd || "") !== String(cwd || "")) continue;
        // A spawned agent inherits its parent's cwd and TUI originator.
        if (!sessionId && (meta.parent_thread_id || meta.source?.subagent)) continue;
        if (sessionId && String(meta.id || meta.session_id || "") !== String(sessionId)) continue;
        if (
          Array.isArray(originators)
          && meta.originator
          && !originators.includes(meta.originator)
        ) continue;
        candidates.push({ path, mtimeMs: stat.mtimeMs });
      } catch {}
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.path || null;
}

const MAX_HISTORY_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_HISTORY_TEXT_CHARS = 64_000;
const MAX_HISTORY_THINKING_CHARS = 8_192;
const MAX_HISTORY_TOOL_CONTENT_CHARS = 4_096;
const MAX_HISTORY_PAGE_BYTES = 96 * 1024;

function sliceWellFormed(value, maxChars) {
  const text = String(value ?? "");
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function compactToolOutputContent(content) {
  if (typeof content === "string") {
    return sliceWellFormed(content, MAX_HISTORY_TOOL_CONTENT_CHARS);
  }
  if (Array.isArray(content)) {
    let remaining = MAX_HISTORY_TOOL_CONTENT_CHARS;
    const compacted = [];
    for (const block of content) {
      if (remaining <= 0) break;
      if (block && typeof block === "object" && typeof block.text === "string") {
        const text = sliceWellFormed(block.text, remaining);
        compacted.push({ ...block, text });
        remaining -= text.length;
      } else {
        const encoded = JSON.stringify(block);
        if (encoded && encoded.length > remaining) break;
        compacted.push(block);
        remaining -= encoded ? encoded.length : 0;
      }
    }
    return compacted;
  }
  if (content && typeof content === "object") {
    try {
      const encoded = JSON.stringify(content);
      if (encoded && encoded.length > MAX_HISTORY_TOOL_CONTENT_CHARS) {
        return sliceWellFormed(encoded, MAX_HISTORY_TOOL_CONTENT_CHARS);
      }
    } catch {
      return "[unavailable]";
    }
  }
  return content;
}

function compactCodexHistoryEvent(event) {
  if (event?.type === "agent.tool_call.end" && event.content !== undefined) {
    const content = compactToolOutputContent(event.content);
    return content === event.content ? event : { ...event, content };
  }
  if (event?.type === "agent.thinking" && typeof event.text === "string") {
    const text = sliceWellFormed(event.text, MAX_HISTORY_THINKING_CHARS);
    return text === event.text ? event : { ...event, text };
  }
  return event;
}

let cachedCodexTranscript = null;

function parsedCodexHistoryItemsFor(transcriptPath, size, mtimeMs) {
  if (cachedCodexTranscript
      && cachedCodexTranscript.transcriptPath === transcriptPath
      && cachedCodexTranscript.size === size
      && cachedCodexTranscript.mtimeMs === mtimeMs) {
    return cachedCodexTranscript.items;
  }
  const lines = readFileSync(transcriptPath, "utf8").split("\n");
  const all = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    for (const event of mapCodexJsonLine(lines[lineIndex], lineIndex)) {
      if ((event.type === "user.text" || event.type === "agent.text") && String(event.text || "").trim()) {
        all.push({
          messageId: event.eventId,
          role: event.type === "user.text" ? "user" : "assistant",
          text: sliceWellFormed(String(event.text).trim(), MAX_HISTORY_TEXT_CHARS),
          createdAt: event.createdAt,
          sequence: all.length,
        });
        continue;
      }
      if ([
        "agent.thinking",
        "agent.tool_call.start",
        "agent.tool_call.end",
        "agent.task.started",
        "agent.task.complete",
        "agent.task.aborted",
        "agent.activity",
      ].includes(event.type)) {
        all.push({
          messageId: event.eventId,
          role: "event",
          event: compactCodexHistoryEvent(event),
          createdAt: event.createdAt,
          sequence: all.length,
        });
      }
    }
  }
  cachedCodexTranscript = { transcriptPath, size, mtimeMs, items: all };
  return all;
}

export function readCodexConversationHistory(path, { beforeCursor, limit = 50 } = {}) {
  if (!path || !existsSync(path)) return { messages: [], nextCursor: null, hasMore: false };
  const stat = statSync(path);
  if (stat.size > MAX_HISTORY_TRANSCRIPT_BYTES) {
    throw new Error("Codex transcript exceeds the local history size limit");
  }
  const all = parsedCodexHistoryItemsFor(path, stat.size, stat.mtimeMs);
  const end = beforeCursor != null && beforeCursor !== "" && Number.isFinite(Number(beforeCursor))
    ? Math.max(0, Math.min(all.length, Number(beforeCursor)))
    : all.length;
  const pageSize = Math.max(1, Math.min(Number(limit) || 50, 100));
  const minimumStart = Math.max(0, end - pageSize);
  const messages = [];
  let start = end;
  let encodedBytes = 0;
  for (let index = end - 1; index >= minimumStart; index -= 1) {
    const item = all[index];
    const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8");
    if (messages.length > 0 && encodedBytes + itemBytes > MAX_HISTORY_PAGE_BYTES) break;
    messages.unshift(item);
    encodedBytes += itemBytes;
    start = index;
  }
  return {
    messages,
    nextCursor: start > 0 ? String(start) : null,
    hasMore: start > 0,
  };
}

export class CodexJsonlScanner {
  constructor({ cwd, startedAt }) {
    this.cwd = cwd;
    this.startedAt = startedAt;
    this.transcriptPath = null;
    this.fileOffset = 0;
    this.lineIndex = 0;
  }

  scan() {
    if (!this.transcriptPath) {
      this.transcriptPath = findCodexTranscript({ cwd: this.cwd, startedAt: this.startedAt });
    }
    if (!this.transcriptPath || !existsSync(this.transcriptPath)) return [];
    const text = readFileSync(this.transcriptPath, "utf8");
    if (text.length <= this.fileOffset) return [];
    const chunk = completeJsonlChunk(text, this.fileOffset);
    this.fileOffset += chunk.length;
    const events = [];
    for (const line of chunk.split("\n")) {
      if (!line.trim()) continue;
      const mapped = mapCodexJsonLine(line, this.lineIndex).filter((event) => {
        // Metadata identifies the live thread even when a resumed transcript is old.
        if (event.type === "agent.session.start") return true;
        const timestamp = Date.parse(event.createdAt || "");
        return !Number.isFinite(timestamp) || timestamp >= this.startedAt - 1000;
      });
      events.push(...mapped);
      this.lineIndex += 1;
    }
    return events.filter((event) => event.text == null || event.text.length > 0);
  }
}
