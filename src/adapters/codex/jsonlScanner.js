import { createHistoryCache, emptyHistory, versionedHistory } from "../../agent/historyBody.js";
import { collectTranscriptAttachments, historyAttachmentResolver } from "../../attachments/transcriptAttachments.js";
import { readJsonlAppend } from "../../utils/jsonl.js";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { displaySafeToolInput } from "../../runtime/displaySafeToolInput.js";
import { codexMessageAttachmentInputs, mapCodexAssistantText, mapCodexNotification } from "./eventMapper.js";

function codexHomeDir(codexHome = null) {
  return codexHome || process.env.CODEX_HOME || join(homedir(), ".codex");
}

function sessionsRoot(codexHome = null) {
  return join(codexHomeDir(codexHome), "sessions");
}

function archivedSessionsRoot(codexHome = null) {
  return join(codexHomeDir(codexHome), "archived_sessions");
}

function normalizeCodexPathForCompare(value) {
  let normalized = String(value || "").trim();
  if (!normalized) return "";
  try {
    if (existsSync(normalized)) {
      normalized = realpathSync.native(normalized);
    }
  } catch {}
  if (process.platform === "win32" || /^[a-zA-Z]:[\\/]/.test(normalized) || normalized.startsWith("\\\\?\\")) {
    normalized = normalized.replace(/^\\\\\?\\/, "").replaceAll("/", "\\").replace(/\\+$/, "");
    if (/^[a-zA-Z]:$/.test(normalized)) normalized += "\\";
    return normalized.toLowerCase();
  }
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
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

function normalizeCodexFileChanges(rawChanges) {
  const entries = [];
  if (Array.isArray(rawChanges)) {
    for (const item of rawChanges.slice(0, 48)) {
      if (!item || typeof item !== "object") continue;
      const path = typeof item.path === "string" ? item.path.trim() : "";
      if (!path) continue;
      const kindType = typeof item.kind === "string"
        ? item.kind
        : (typeof item.kind?.type === "string" ? item.kind.type : (typeof item.type === "string" ? item.type : "update"));
      const diff = typeof item.diff === "string"
        ? item.diff
        : (typeof item.unified_diff === "string" ? item.unified_diff : (typeof item.content === "string" ? item.content : ""));
      const movePath = typeof item.move_path === "string" && item.move_path.trim()
        ? item.move_path.trim()
        : (typeof item.movePath === "string" && item.movePath.trim() ? item.movePath.trim() : null);
      entries.push({ path, kind: { type: kindType }, diff, ...(movePath ? { move_path: movePath } : {}) });
    }
  } else if (rawChanges && typeof rawChanges === "object") {
    for (const [rawPath, change] of Object.entries(rawChanges).slice(0, 48)) {
      const path = String(rawPath || "").trim();
      if (!path || !change || typeof change !== "object") continue;
      const kindType = typeof change.type === "string"
        ? change.type
        : (typeof change.kind?.type === "string" ? change.kind.type : "update");
      const diff = typeof change.unified_diff === "string"
        ? change.unified_diff
        : (typeof change.diff === "string" ? change.diff : (typeof change.content === "string" ? change.content : ""));
      const movePath = typeof change.move_path === "string" && change.move_path.trim()
        ? change.move_path.trim()
        : (typeof change.movePath === "string" && change.movePath.trim() ? change.movePath.trim() : null);
      entries.push({ path, kind: { type: kindType }, diff, ...(movePath ? { move_path: movePath } : {}) });
    }
  }
  if (!entries.length) return [];
  // Keep total encoded payload safely below displaySafeToolInput's 16 KB cap
  // so multi-file Codex patches never collapse into `{ preview, truncated }`.
  const perFileBudget = Math.max(256, Math.floor(10_000 / entries.length));
  return entries.map((entry) => ({
    ...entry,
    diff: entry.diff.length > perFileBudget ? `${entry.diff.slice(0, perFileBudget)}\n...` : entry.diff,
  }));
}

export function mapCodexJsonLine(line, lineIndex = 0, attachmentOptions = {}) {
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
  if (raw.type === "compacted") {
    return [{
      ...base,
      type: "agent.activity",
      activity: "context_compacted",
      phase: "completed",
      rolloutFallback: true,
      compactionFallback: true,
      nativeTurnId: payload.turn_id,
      eventId: eventId(raw, lineIndex, "rollout-compaction"),
    }];
  }
  if (raw.type === "event_msg") {
    // Current rollouts store visible messages as completed items. Reading generic
    // response_item messages would also publish injected environment instructions.
    const item = payload.type === "item_completed" ? payload.item : null;
    if (item?.id && (item.type === "Sleep" ||
        (String(item.type).toLowerCase() === "extension" && item.kind === "clock.sleep"))) {
      return mapCodexNotification("item/completed", {
        item: { ...item, type: "sleep" }, turnId: payload.turn_id,
      }).map(event => ({ ...event, createdAt }));
    }
    if (item?.id && item.type === "FileChange") {
      const changes = normalizeCodexFileChanges(item.changes);
      if (changes.length) {
        const status = String(item.status || "completed").toLowerCase();
        return [{
          ...base,
          type: "agent.tool_call.end",
          tool: "apply_patch",
          callId: item.id,
          input: displaySafeToolInput({ changes }),
          content: String(item.status || "completed").slice(0, 128),
          isError: ["failed", "declined", "error"].includes(status),
          eventId: eventId(raw, lineIndex, "file-change"),
        }];
      }
    }
    if (item?.id && ["ContextCompaction", "EnteredReviewMode", "ExitedReviewMode"].includes(item.type)) {
      const type = item.type[0].toLowerCase() + item.type.slice(1);
      const reviewText = item.review
        ?? item.user_facing_hint
        ?? (typeof item.review_output === "string" ? item.review_output : item.review_output?.overall_explanation);
      return mapCodexNotification("item/completed", {
        item: { ...item, type, ...(reviewText != null ? { review: reviewText } : {}) },
        turnId: payload.turn_id,
      }).map(event => ({ ...event, createdAt }));
    }
    const itemText = () => (Array.isArray(item?.content) ? item.content : [])
      .filter(part => part?.type === "text" || part?.type === "Text").map(part => part.text).join("\n");
    if (payload.type === "user_message" || item?.type === "UserMessage") {
      const text = String(item ? itemText() : payload.message || "").trim();
      const messageId = eventId(raw, lineIndex, "user");
      const { paths, inline } = codexMessageAttachmentInputs(payload, item);
      const source = { text, paths, inline: [...inline, ...(attachmentOptions.inline || [])] };
      const sources = attachmentOptions.sources;
      if (sources && (text || paths.length || source.inline.length)) sources.set(messageId, source);
      const attachments = sources ? [] : collectTranscriptAttachments({
        ...source, context: attachmentOptions.context, local: attachmentOptions.local, messageId,
      });
      return [{ ...base, type: "user.text", text, eventId: messageId,
        ...(attachments.length ? { attachments } : {}) }];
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
        phase: "completed",
        compactionFallback: true,
        nativeTurnId: payload.turn_id,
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
          tokens_used: Number(
            payload.goal?.tokensUsed ?? payload.tokensUsed ?? payload.tokens_used ?? payload.goal?.tokens_used ?? 0,
          ),
          token_budget: Number(
            payload.goal?.tokenBudget ?? payload.tokenBudget ?? payload.token_budget ?? payload.goal?.token_budget ?? 0,
          ),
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
      const tool = payload.namespace && payload.name
        ? `${payload.namespace}.${payload.name}`
        : payload.name || "tool";
      let input = payload.input || payload.arguments || {};
      if (typeof input === "string" && payload.type === "function_call") {
        try { input = JSON.parse(input); } catch { input = {}; }
      }
      return [{
        ...base,
        type: "agent.tool_call.start",
        callId: payload.call_id || payload.id,
        tool,
        input: displaySafeToolInput(input),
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

function readThreadRowFromStateDb(threadId, { codexHome = null } = {}) {
  const id = String(threadId || "").trim();
  if (!id) return null;
  const sqliteRoot = process.env.CODEX_SQLITE_HOME || codexHomeDir(codexHome);
  const dbPath = join(sqliteRoot, "state_5.sqlite");
  if (!existsSync(dbPath)) return null;
  let db = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
    const columns = db.pragma("table_info(threads)").map((col) => col.name);
    if (!columns.includes("id")) return null;
    const selectCols = [
      "id",
      columns.includes("rollout_path") ? "rollout_path" : "NULL AS rollout_path",
      columns.includes("model_provider") ? "model_provider" : "NULL AS model_provider",
      columns.includes("cwd") ? "cwd" : "NULL AS cwd",
      columns.includes("archived") ? "archived" : "0 AS archived",
    ];
    return db.prepare(`SELECT ${selectCols.join(", ")} FROM threads WHERE id = ? LIMIT 1`).get(id) || null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

function scanAllCodexSessionsForThread(threadId, { codexHome = null } = {}) {
  const id = String(threadId || "").trim();
  if (!id) return null;
  const matchesFile = (path) => {
    const meta = sessionMeta(path);
    const metaId = String(meta.id || meta.session_id || "");
    if (metaId !== id) return null;
    return {
      rolloutPath: path,
      modelProvider: String(meta.model_provider || "").trim() || null,
      cwd: String(meta.cwd || "").trim() || null,
      originator: String(meta.originator || "").trim() || null,
      meta,
    };
  };
  const root = sessionsRoot(codexHome);
  if (existsSync(root)) {
    let years = [];
    try { years = readdirSync(root).sort().reverse(); } catch {}
    for (const year of years) {
      const yearDir = join(root, year);
      let months = [];
      try { months = readdirSync(yearDir).sort().reverse(); } catch { continue; }
      for (const month of months) {
        const monthDir = join(yearDir, month);
        let days = [];
        try { days = readdirSync(monthDir).sort().reverse(); } catch { continue; }
        for (const day of days) {
          const dayDir = join(monthDir, day);
          let files = [];
          try { files = readdirSync(dayDir); } catch { continue; }
          // Fast path: check files whose name contains the thread id first.
          const prioritized = [
            ...files.filter((name) => name.endsWith(".jsonl") && name.includes(id)),
            ...files.filter((name) => name.endsWith(".jsonl") && !name.includes(id)),
          ];
          for (const name of prioritized) {
            const match = matchesFile(join(dayDir, name));
            if (match) return { ...match, archived: false };
          }
        }
      }
    }
  }
  const archivedRoot = archivedSessionsRoot(codexHome);
  if (existsSync(archivedRoot)) {
    let files = [];
    try { files = readdirSync(archivedRoot); } catch {}
    const prioritized = [
      ...files.filter((name) => name.endsWith(".jsonl") && name.includes(id)),
      ...files.filter((name) => name.endsWith(".jsonl") && !name.includes(id)),
    ];
    for (const name of prioritized) {
      const match = matchesFile(join(archivedRoot, name));
      if (match) return { ...match, archived: true };
    }
  }
  return null;
}

export function readCodexThreadResumeInfo(threadId, { codexHome = null } = {}) {
  const id = String(threadId || "").trim();
  if (!id) return null;
  const row = readThreadRowFromStateDb(id, { codexHome });
  if (row) {
    const rolloutPath = row.rollout_path && existsSync(row.rollout_path) ? row.rollout_path : null;
    const meta = rolloutPath ? sessionMeta(rolloutPath) : {};
    const modelProvider = String(row.model_provider || meta.model_provider || "").trim() || null;
    const cwd = String(row.cwd || meta.cwd || "").trim() || null;
    const originator = String(meta.originator || "").trim() || null;
    if (rolloutPath || modelProvider || cwd) {
      return {
        threadId: id,
        rolloutPath,
        modelProvider,
        cwd,
        originator,
        archived: Boolean(row.archived),
      };
    }
  }
  const scanned = scanAllCodexSessionsForThread(id, { codexHome });
  return scanned ? { threadId: id, ...scanned } : null;
}

export function findCodexTranscript({
  cwd,
  startedAt,
  sessionId = null,
  originators = ["codex-tui", "codex_exec"],
  codexHome = null,
}) {
  const normalizedCwd = normalizeCodexPathForCompare(cwd);
  if (sessionId) {
    const resumeInfo = readCodexThreadResumeInfo(sessionId, { codexHome });
    if (resumeInfo?.rolloutPath && existsSync(resumeInfo.rolloutPath)) {
      const cwdMatches = !normalizedCwd
        || !resumeInfo.cwd
        || normalizeCodexPathForCompare(resumeInfo.cwd) === normalizedCwd;
      const originatorMatches = !Array.isArray(originators)
        || !resumeInfo.originator
        || originators.includes(resumeInfo.originator);
      if (cwdMatches && originatorMatches) {
        return resumeInfo.rolloutPath;
      }
    }
  }
  const candidates = [];
  for (const offset of [0, -1]) {
    const date = new Date(Date.now() + offset * 24 * 60 * 60 * 1000);
    const dir = join(sessionsRoot(codexHome), ...dateParts(date));
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(dir, name);
      try {
        const stat = statSync(path);
        // Only apply freshness bounds during heuristic discovery of a newly
        // started session; an explicit sessionId lookup may target a resumed
        // rollout created earlier in the same day or on a prior day.
        if (!sessionId) {
          if (stat.birthtimeMs > 0 && stat.birthtimeMs < startedAt - 5000) continue;
          if (stat.mtimeMs < startedAt - 5000) continue;
        }
        const meta = sessionMeta(path);
        if (normalizeCodexPathForCompare(meta.cwd) !== normalizedCwd) continue;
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

const cachedCodexHistory = createHistoryCache("codex");

// A rollout can store both the context replacement and a completed native
// item. Prefer the item identity so the live app-server copy dedupes with it.
function codexAttachmentRecord(line) {
  if (!line.includes('"user_message"') && !line.includes('"UserMessage"') && !line.includes('"input_image"')
      && !line.includes('"task_started"') && !line.includes('"task_complete"')) return {};
  try {
    const { type, payload } = JSON.parse(line);
    if (type === "event_msg") {
      return {
        boundary: ["task_started", "task_complete", "turn_aborted"].includes(payload.type),
        user: payload.type === "user_message" || payload.item?.type === "UserMessage",
        turnId: payload.turn_id,
      };
    }
    if (type === "response_item" && payload.role === "user") {
      return { turnId: payload.turn_id, inline: codexMessageAttachmentInputs(payload, payload).inline };
    }
  } catch {}
  return {};
}

function* codexRolloutEvents(lines, state, accept = () => true, flushAtTurnEnd = false, attachmentOptions = {}) {
  const records = attachmentOptions.context || attachmentOptions.sources ? lines.map(codexAttachmentRecord) : [];
  const consumed = new Set();
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const record = records[index];
    let inline;
    if (record?.boundary) state.inlineAttachments = null;
    if (record?.inline?.length && !consumed.has(index)) state.inlineAttachments = record;
    if (record?.user) {
      const prior = state.inlineAttachments;
      if (prior && (!prior.turnId || !record.turnId || prior.turnId === record.turnId)) {
        inline = prior.inline;
      } else {
        for (let next = index + 1; next < Math.min(index + 12, records.length); next++) {
          const candidate = records[next];
          if (candidate.boundary || candidate.user) break;
          if (!candidate.inline?.length || (candidate.turnId && record.turnId && candidate.turnId !== record.turnId)) continue;
          inline = candidate.inline;
          consumed.add(next);
          break;
        }
      }
      state.inlineAttachments = null;
    }
    for (let event of mapCodexJsonLine(line, state.lineIndex++, { ...attachmentOptions, inline }).filter(accept)) {
      if (event.activity === "context_compacted") {
        const turnId = event.nativeTurnId || state.turnId;
        if (turnId && state.turnId && turnId !== state.turnId) {
          if (state.pendingCompaction) yield state.pendingCompaction;
          state.pendingCompaction = null;
          state.emittedCompaction = null;
          state.compactionItemSeen = false;
        }
        state.turnId = turnId;
        if (event.compactionFallback) {
          if (turnId) {
            const operationId = `codex_compact_turn_${turnId}`;
            event = { ...event, nativeTurnId: turnId, operationId, eventId: operationId };
          }
        }
        if (event.rolloutFallback) {
          if (!state.compactionItemSeen && !state.emittedCompaction) state.pendingCompaction ||= event;
          continue;
        }
        if (event.compactionFallback && (state.compactionItemSeen || state.emittedCompaction)) continue;
        if (!event.compactionFallback && state.emittedCompaction) {
          event = { ...event, replacesOperationId: state.emittedCompaction.operationId || state.emittedCompaction.eventId };
        }
        state.pendingCompaction = null;
        state.compactionItemSeen = !event.compactionFallback;
        if (event.compactionFallback) state.emittedCompaction = event;
      } else if (event.type === "user.text" || event.type === "agent.task.started") {
        if (state.pendingCompaction) yield state.pendingCompaction;
        state.pendingCompaction = null;
        state.emittedCompaction = null;
        state.compactionItemSeen = false;
        if (event.type === "agent.task.started") state.turnId = event.id;
      } else if (flushAtTurnEnd && event.type.startsWith("agent.task.") && state.pendingCompaction) {
        yield state.pendingCompaction;
        state.emittedCompaction = state.pendingCompaction;
        state.pendingCompaction = null;
      }
      yield event;
    }
  }
}

function parseCodexHistory(transcriptPath) {
  const lines = readFileSync(transcriptPath, "utf8").split("\n");
  const all = [];
  const state = { lineIndex: 0 };
  const attachmentSources = new Map();
  const events = [...codexRolloutEvents(lines, state, undefined, false, { sources: attachmentSources })];
  if (state.pendingCompaction) events.push(state.pendingCompaction);
  const waitIds = new Set(events.filter(event => event.callId &&
    (event.tool === "wait" || event.tool === "clock.sleep")).map(event => event.callId));
  const waitEvents = new Map();
  for (const event of events) {
    if (!waitIds.has(event.callId) || !event.type.startsWith("agent.tool_call.")) continue;
    const phase = event.type === "agent.tool_call.start" ? "started" : "completed";
    const id = `codex_item_${event.callId.slice(0, 195)}_${phase}`;
    const existing = waitEvents.get(id);
    if (existing) {
      // The Responses item carries the result, while the native item carries
      // duration even when there is no saved function call.
      existing.input ??= event.input;
      if (event.content != null && (existing.content == null || existing.content === "completed")) {
        existing.content = event.content;
      }
    } else {
      waitEvents.set(id, { ...event, tool: event.tool ?? "wait", eventId: id });
    }
    event.eventId = id;
  }
  for (let event of events) {
    const id = event.eventId;
    if (waitEvents.has(id)) {
      event = waitEvents.get(id);
      waitEvents.set(id, null);
    }
    if (!event) continue;
    if ((event.type === "user.text" || event.type === "agent.text") && (attachmentSources.has(id) || String(event.text || "").trim())) {
      all.push({
        messageId: event.eventId,
        role: event.type === "user.text" ? "user" : "assistant",
        text: String(event.text).trim(),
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
      "review.started",
      "review.completed",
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
  return { all, attachmentSources };
}

export function readCodexConversationHistory(path, { beforeCursor, limit = 50, historyVersion, historyBudget, attachmentContext, localAttachments, attachmentMode, ...options } = {}) {
  if (!path || !existsSync(path)) return emptyHistory({ historyVersion, limit, ...options });
  const stat = statSync(path);
  if (stat.size > MAX_HISTORY_TRANSCRIPT_BYTES) {
    throw new Error("Codex transcript exceeds the local history size limit");
  }
  const { all, attachmentSources } = cachedCodexHistory(path, stat, () => parseCodexHistory(path));
  const { resolve, outline } = historyAttachmentResolver(all, attachmentSources, {
    context: attachmentContext, local: localAttachments, mode: attachmentMode,
    outline: options.outline, body: options.body,
  });
  const end = beforeCursor != null && beforeCursor !== "" && Number.isFinite(Number(beforeCursor))
    ? Math.max(0, Math.min(all.length, Number(beforeCursor)))
    : all.length;
  const pageSize = Math.max(1, Math.min(Number(limit) || 50, 100));
  if (historyVersion === 2) return versionedHistory(all, end, pageSize, { ...options, beforeCursor, outline }, resolve, historyBudget);
  const minimumStart = Math.max(0, end - pageSize);
  const messages = [];
  let start = end;
  let encodedBytes = 0;
  for (let index = end - 1; index >= minimumStart; index -= 1) {
    const raw = resolve(all[index]);
    const item = raw.event ? raw : { ...raw, text: sliceWellFormed(raw.text, MAX_HISTORY_TEXT_CHARS) };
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
  constructor({ cwd, startedAt, now = () => Date.now() }) {
    this.cwd = cwd;
    this.startedAt = startedAt;
    this.transcriptPath = null;
    this.position = {};
    this.rollout = { lineIndex: 0 };
    this.now = now;
  }

  scan() {
    if (!this.transcriptPath) {
      this.transcriptPath = findCodexTranscript({ cwd: this.cwd, startedAt: this.startedAt });
    }
    const { chunk, reset } = readJsonlAppend(this.transcriptPath, this.position);
    if (reset) this.rollout = { lineIndex: 0 };
    const previousFallback = this.rollout.pendingCompaction;
    const events = chunk ? [...codexRolloutEvents(chunk.split("\n"), this.rollout, (event) => {
        // Metadata identifies the live thread even when a resumed transcript is old.
        if (event.type === "agent.session.start") return true;
        const timestamp = Date.parse(event.createdAt || "");
        return !Number.isFinite(timestamp) || timestamp >= this.startedAt - 1000;
    }, true, { context: this.attachmentContext?.() })] : [];
    const pending = this.rollout.pendingCompaction;
    if (pending && pending !== previousFallback) this.fallbackReadyAt = this.now() + 1000;
    if (pending && this.now() >= this.fallbackReadyAt) {
      this.rollout.pendingCompaction = null;
      this.rollout.emittedCompaction = pending;
      events.push(pending);
    }
    return events.filter((event) => event.text == null || event.text.length > 0 || event.attachments?.length);
  }
}
