import { emptyHistory, versionedHistory } from "../agent/historyBody.js";
import { transcriptAttachmentCacheKey } from "../attachments/transcriptAttachments.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { claudeConversationTimelineItemsFromRaw } from "./claudeTranscriptMessages.js";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_PAGE_BYTES = 96 * 1024;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_TOOL_RESULT_CHARS = 4096;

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

function compactToolResultContent(content) {
  if (typeof content === "string") {
    return sliceWellFormed(content, MAX_TOOL_RESULT_CHARS);
  }
  if (Array.isArray(content)) {
    let remaining = MAX_TOOL_RESULT_CHARS;
    const compacted = [];
    for (const block of content) {
      if (remaining <= 0) break;
      if (block?.type === "text") {
        const text = sliceWellFormed(block.text || "", remaining);
        compacted.push({ type: "text", text });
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
      if (encoded && encoded.length > MAX_TOOL_RESULT_CHARS) {
        return sliceWellFormed(encoded, MAX_TOOL_RESULT_CHARS);
      }
    } catch {
      return "[unavailable]";
    }
  }
  return content;
}

function compactHistoryEvent(event) {
  if (event?.type !== "agent.tool_call.end") return event;
  const content = compactToolResultContent(event.content);
  return content === event.content ? event : { ...event, content };
}

function truncateUtf8Bytes(value, maxBytes) {
  const text = String(value ?? "");
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  // Buffer.write stops cleanly before a partial multi-byte UTF-8 sequence.
  const buffer = Buffer.allocUnsafe(maxBytes);
  const written = buffer.write(text, 0, maxBytes, "utf8");
  return buffer.toString("utf8", 0, written);
}

function parseMessages(text, attachmentContext, localAttachments) {
  const messages = [];
  const commands = new Map();
  let lineIndex = 0;
  for (const line of text.split("\n")) {
    lineIndex += 1;
    if (!line.trim()) continue;
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    for (const message of claudeConversationTimelineItemsFromRaw(raw, { lineIndex, commands, attachmentContext, localAttachments })) {
      messages.push(message.event
        ? { ...message, event: compactHistoryEvent(message.event), sequence: messages.length }
        : {
            ...message,
            text: message.text,
            sequence: messages.length,
          });
    }
  }
  return messages;
}

function cursorIndex(cursor, length) {
  if (cursor == null || cursor === "") return length;
  const parsed = Number.parseInt(String(cursor), 10);
  if (!Number.isFinite(parsed)) return length;
  return Math.max(0, Math.min(length, parsed));
}

// A transcript is parsed whole on every request, and paging back through a long
// conversation re-reads and re-parses the entire file once per page. The file
// only changes when the Agent appends to it, so the parsed timeline is kept
// against the (mtime, size) it was built from and reused until either moves.
// One entry: reading is per-session and requests for a transcript arrive
// together, so a larger cache would only hold timestamps nothing asks for.
let cachedTranscript = null;

function parsedMessagesFor(transcriptPath, size, mtimeMs, attachmentContext, localAttachments) {
  const cacheKey = transcriptAttachmentCacheKey(attachmentContext, localAttachments);
  if (cachedTranscript
      && cachedTranscript.transcriptPath === transcriptPath
      && cachedTranscript.cacheKey === cacheKey
      && cachedTranscript.size === size
      && cachedTranscript.mtimeMs === mtimeMs) {
    return cachedTranscript.messages;
  }
  const messages = parseMessages(readFileSync(transcriptPath, "utf8"), attachmentContext, localAttachments);
  cachedTranscript = { transcriptPath, size, mtimeMs, messages, cacheKey };
  return messages;
}

export function claudeTranscriptPathForSession(cwd, sessionId) {
  const normalizedSessionId = String(sessionId || "").trim();
  if (!normalizedSessionId) return null;
  const projectId = String(cwd || "").replace(/[^a-zA-Z0-9-]/g, "-");
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return join(claudeConfigDir, "projects", projectId, `${normalizedSessionId}.jsonl`);
}

export function readClaudeConversationHistory(
  transcriptPath,
  { beforeCursor = null, limit = DEFAULT_LIMIT, historyVersion, historyBudget, attachmentContext, localAttachments, ...options } = {},
) {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return emptyHistory({ historyVersion, limit, ...options });
  }
  const stat = statSync(transcriptPath);
  const size = stat.size;
  if (size > MAX_TRANSCRIPT_BYTES) {
    const error = new Error("Claude transcript exceeds the local history size limit");
    error.code = "TRANSCRIPT_TOO_LARGE";
    throw error;
  }
  const all = parsedMessagesFor(transcriptPath, size, stat.mtimeMs, attachmentContext, localAttachments);
  const end = cursorIndex(beforeCursor, all.length);
  const pageSize = Math.max(1, Math.min(MAX_LIMIT, Number(limit) || DEFAULT_LIMIT));
  if (historyVersion === 2) return versionedHistory(all, end, pageSize, options, undefined, historyBudget);
  const minimumStart = Math.max(0, end - pageSize);
  const messages = [];
  let start = end;
  let encodedBytes = 0;
  for (let index = end - 1; index >= minimumStart; index -= 1) {
    const raw = all[index];
    const item = raw.event ? raw : { ...raw, text: truncateUtf8Bytes(raw.text, MAX_MESSAGE_BYTES) };
    const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8");
    if (messages.length > 0 && encodedBytes + itemBytes > MAX_PAGE_BYTES) break;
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
