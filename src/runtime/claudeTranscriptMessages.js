import { collectTranscriptAttachments } from "../attachments/transcriptAttachments.js";
import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

import { redactDisplayText } from "../security/displayRedaction.js";
import { displaySafeToolInput } from "./displaySafeToolInput.js";
import { contextCompactionEvent } from "../agent/slashCommands.js";

export function claudeCompactionFromRecord(raw) {
  if (raw?.type !== "system" || raw.subtype !== "compact_boundary") return null;
  const compact = raw.compact_metadata || raw.compactMetadata || {};
  const sourceId = raw.uuid || raw.message?.id;
  const eventId = sourceId ? `claude_${String(sourceId).slice(0, 80)}_context_compacted_0` : undefined;
  return contextCompactionEvent("claude", "completed", {
    summary: "Claude compacted the conversation context",
    eventId,
    operationId: eventId,
    ...(compact.trigger === "manual" ? { commandName: "compact" } : {}),
    ...(raw.timestamp ? { createdAt: raw.timestamp } : {}),
    metadata: {
      trigger: compact.trigger,
      pre_tokens: compact.pre_tokens ?? compact.preTokens,
      post_tokens: compact.post_tokens ?? compact.postTokens,
      duration_ms: compact.duration_ms ?? compact.durationMs,
    },
  });
}

function textEntries(content) {
  if (typeof content === "string") return [{ text: content, blockIndex: 0 }];
  if (!Array.isArray(content)) return [];
  const entries = [];
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    if (block?.type === "text" && typeof block.text === "string") {
      entries.push({ text: block.text, blockIndex: index });
    }
  }
  return entries;
}

const LOCAL_COMMAND_MARKERS = [
  "<local-command-caveat>",
  "<local-command-stdout>",
  "<command-name>",
];

export function isLocalCommandRecord(text) {
  const value = String(text || "").trim();
  return LOCAL_COMMAND_MARKERS.some((marker) => value.startsWith(marker));
}

function stableMessageId(raw, lineIndex, role, blockIndex, text) {
  const sourceId = raw.uuid || raw.message?.id || raw.id;
  if (sourceId) {
    return `claude_${String(sourceId).slice(0, 80)}_${role}_${blockIndex}`;
  }
  return `claude_${createHash("sha256")
    .update(`${lineIndex}\0${role}\0${blockIndex}\0${text}`)
    .digest("hex")
    .slice(0, 24)}`;
}

function claudeTextMessage(raw, text, blockIndex, { role, lineIndex, commands, isLocalCommandOutput }) {
  const value = text.trim();
  if (!value) return null;
  const message = {
    messageId: stableMessageId(raw, lineIndex, role, blockIndex, value),
    role, text: value,
    createdAt: typeof raw.timestamp === "string" ? raw.timestamp : null,
    ...(isLocalCommandOutput ? { commandOutput: true } : {}),
  };
  if (role !== "user" || !isLocalCommandRecord(value)) return message;
  const command = /^<command-name>\/([a-zA-Z0-9:_-]+)<\/command-name>\s*<command-message>[^<]*<\/command-message>\s*<command-args>([\s\S]*?)<\/command-args>$/.exec(value);
  if (command) {
    const [, commandName, args] = command;
    if (commands && raw.uuid) {
      commands.set(raw.uuid, commandName);
      if (commands.size > 128) commands.delete(commands.keys().next().value);
    }
    // Compaction already has its own typed native boundary.
    if (commandName === "compact") return null;
    return { ...message, commandName,
      text: redactDisplayText(`/${commandName}${args.trim() ? ` ${args.trim()}` : ""}`, 8192) };
  }
  const output = /^<local-command-stdout>([\s\S]*?)<\/local-command-stdout>$/.exec(value);
  const commandName = commands?.get(raw.parentUuid);
  if (!output || !commandName) return null;
  const rendered = redactDisplayText(stripVTControlCharacters(output[1]), 16_384).trim();
  if (!rendered) return null;
  if (raw.uuid) {
    commands.set(raw.uuid, commandName);
    if (commands.size > 128) commands.delete(commands.keys().next().value);
  }
  // Successful compaction is already represented by its typed boundary.
  if (commandName === "compact" && /^Compacted\b/i.test(rendered)) return null;
  return { ...message, role: "assistant", text: rendered, commandName, commandOutput: true };
}

function withUserAttachments(messages, raw, { attachmentContext, localAttachments, lineIndex, attachmentSources }) {
  if ((!attachmentContext && !attachmentSources) || raw.type !== "user" || raw.isMeta || raw.isSidechain) return messages;
  const first = messages.find(message => message.role === "user");
  const content = raw.message?.content;
  const inline = Array.isArray(content) ? content
    .filter(block => ["image", "document"].includes(block?.type) && block.source?.type === "base64")
    .map(block => ({ mime: block.source.media_type, data: block.source.data, name: block.name || block.title })) : [];
  const messageId = first?.messageId || stableMessageId(raw, lineIndex, "user", 0, "attachments");
  const text = messages.filter(message => message.role === "user").map(message => message.text).join("\n");
  if (attachmentSources) {
    if (!first && !inline.length) return messages;
    attachmentSources.set(messageId, { inline, text });
    return first ? messages : [...messages, { messageId, role: "user", text: "", createdAt: raw.timestamp || null }];
  }
  const attachments = collectTranscriptAttachments({
    context: attachmentContext, messageId, inline, local: localAttachments, text,
  });
  if (!attachments.length) return messages;
  return first ? messages.map(message => message === first ? { ...message, attachments } : message)
    : [...messages, { messageId, role: "user", text: "", createdAt: raw.timestamp || null, attachments }];
}

export function claudeConversationMessagesFromRaw(raw, options = {}) {
  const { lineIndex = 0, commands } = options;
  const isLocalCommandOutput = raw?.type === "system" && raw?.subtype === "local_command_output";
  const role = raw?.type === "assistant" || isLocalCommandOutput
    ? "assistant"
    : raw?.type === "user"
      ? "user"
      : null;
  if (!role) return [];
  const content = isLocalCommandOutput ? raw.content : raw.message?.content;
  const messages = textEntries(content)
    .map(({ text, blockIndex }) => claudeTextMessage(raw, text, blockIndex,
      { role, lineIndex, commands, isLocalCommandOutput }))
    .filter(Boolean);
  return withUserAttachments(messages, raw, { ...options, lineIndex });
}

function safeToolResult(content) {
  if (typeof content === "string") return content.slice(0, 16_384);
  if (Array.isArray(content)) {
    return content.slice(0, 100).map((item) => {
      if (item?.type === "text") return { type: "text", text: String(item.text || "").slice(0, 16_384) };
      return displaySafeToolInput(item && typeof item === "object" ? item : {});
    });
  }
  return displaySafeToolInput(content && typeof content === "object" ? content : {});
}

export function claudeConversationTimelineItemsFromRaw(raw, options = {}) {
  const { lineIndex = 0, commands } = options;
  const compact = claudeCompactionFromRecord(raw);
  if (compact) return [{
    messageId: compact.eventId || stableMessageId(raw, lineIndex, "event", 0, "context_compacted"),
    role: "event", createdAt: raw.timestamp || null, event: compact,
  }];
  const isLocalCommandOutput = raw?.type === "system" && raw?.subtype === "local_command_output";
  const role = raw?.type === "assistant" || isLocalCommandOutput
    ? "assistant"
    : raw?.type === "user"
      ? "user"
      : null;
  if (!role) return [];
  const content = isLocalCommandOutput ? raw.content : raw?.message?.content;
  if (!Array.isArray(content)) {
    return claudeConversationMessagesFromRaw(raw, options);
  }
  const items = [];
  for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
    const block = content[blockIndex];
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
      const message = claudeTextMessage(raw, block.text, blockIndex,
        { role, lineIndex, commands, isLocalCommandOutput });
      if (message) items.push(message);
    }
    if (raw.type === "assistant" && block?.type === "tool_use") {
      items.push({
        messageId: stableMessageId(raw, lineIndex, "event", blockIndex, `tool-start:${block.id || block.name || "tool"}`),
        role: "event",
        createdAt: typeof raw.timestamp === "string" ? raw.timestamp : null,
        event: {
          type: "agent.tool_call.start",
          provider: "claude",
          callId: block.id,
          tool: String(block.name || "tool").slice(0, 128),
          input: displaySafeToolInput(block.input),
        },
      });
    }
    if (raw.type === "user" && block?.type === "tool_result") {
      items.push({
        messageId: stableMessageId(raw, lineIndex, "event", blockIndex, `tool-end:${block.tool_use_id || blockIndex}`),
        role: "event",
        createdAt: typeof raw.timestamp === "string" ? raw.timestamp : null,
        event: {
          type: "agent.tool_call.end",
          provider: "claude",
          callId: block.tool_use_id,
          content: safeToolResult(block.content),
          isError: Boolean(block.is_error),
        },
      });
    }
  }
  return withUserAttachments(items, raw, { ...options, lineIndex });
}
