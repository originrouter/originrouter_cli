import { emptyHistory, versionedHistory } from "../../agent/historyBody.js";
import { plannerOmission, plannerTextReader, userInputOmission } from './plannerText.js';
import { agyNativeAttachmentPaths, collectTranscriptAttachments, transcriptAttachmentCacheKey } from "../../attachments/transcriptAttachments.js";
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { displaySafeToolInput } from '../../runtime/displaySafeToolInput.js';
import { contextCompactionEvent } from '../../agent/slashCommands.js';

export function isAgyCompactInput(text) {
  return /^\/compact(?:[ \t]+[^\r\n]+)?$/.test(String(text || '').trim());
}

const compactOperationId = (nativeId, step) => `${nativeId}:agy-compact-${step}`;

function userInput(content) {
  return content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/)?.[1] ?? content;
}

function compactionStatePath(stateDir, nativeId) {
  return join(stateDir, 'agy-compactions', createHash('sha256').update(nativeId).digest('hex') + '.json');
}

export function removeAgyCompactionOutcomes(stateDir, nativeId) {
  if (stateDir && nativeId) rmSync(compactionStatePath(stateDir, nativeId), { force: true });
}

function readCompactionOutcomes(path) {
  try {
    if (statSync(path).size > 64 * 1024) return {};
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

// Persist wrapper-observed failures and cancellations against a verified
// native input step. The provider's successful checkpoint remains canonical.
export function saveAgyCompactionOutcome(stateDir, nativeId, step, phase) {
  if (!stateDir || !nativeId || !Number.isInteger(step)) return;
  const path = compactionStatePath(stateDir, nativeId);
  const outcomes = readCompactionOutcomes(path);
  outcomes[step] = phase;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(Object.fromEntries(Object.entries(outcomes).slice(-512))), { mode: 0o600 });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

export function agyCompactionOutcome(nativeId, step, phase) {
  return contextCompactionEvent('agy', phase, {
    operationId: compactOperationId(nativeId, step),
    commandName: 'compact',
    eventId: `${nativeId}:agy-step-${step}:compact-outcome`,
  });
}

export function agyTranscriptPath(sessionId, home = homedir()) {
  if (!/^[a-zA-Z0-9_-]{1,191}$/.test(String(sessionId || ''))) return null;
  return join(home, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
}

// Before starting an unnamed native process we only need byte offsets, not
// the contents of the user's histories. Native row times have second precision.
export function agyTranscriptOffsets(home = homedir()) {
  const offsets = new Map();
  const brain = join(home, '.gemini', 'antigravity-cli', 'brain');
  let entries;
  try { entries = readdirSync(brain, { withFileTypes: true }); } catch { return offsets; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const stat = statSync(agyTranscriptPath(entry.name, home));
      offsets.set(entry.name, { ino: stat.ino, size: stat.size });
    } catch { /* A new or empty conversation may have no transcript yet. */ }
  }
  return offsets;
}

export function agyTranscriptRows(text) {
  const rows = new Map();
  for (const line of text.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (Number.isInteger(row.step_index)) rows.set(row.step_index, row);
  }
  return rows;
}

export function agyTranscriptItems(text, { includeToolStarts = true, nativeSessionId = '', attachmentContext, transcriptPath, localAttachments, includeUserOmissions = false } = {}) {
  const nativeDir = transcriptPath ? join(dirname(dirname(dirname(transcriptPath))), '.user_uploaded') : null;
  const rows = agyTranscriptRows(text);
  const sortedRows = [...rows.values()].sort((a, b) => a.step_index - b.step_index);
  // Pair each PLANNER_RESPONSE's tool calls locally against its own trailing
  // GENERIC result rows (including RUNNING rows so in-progress steps never
  // shift subsequent turns). Matching locally prevents an unexecuted/aborted
  // tool call or RUNNING row from drifting FIFO pairing for the rest of the
  // transcript, and keeps history callIds aligned with live `step-${stepIdx}`
  // hooks even while a tool is still in flight at the active tail.
  const pairedStartCallIds = new Map();
  const pairedEndCallIds = new Map();
  if (includeToolStarts) {
    const boundaryTypes = new Set(['PLANNER_RESPONSE', 'USER_INPUT', 'CHECKPOINT', 'ERROR_MESSAGE']);
    for (let i = 0; i < sortedRows.length; i++) {
      const row = sortedRows[i];
      if (row.status && !['DONE', 'ERROR'].includes(row.status)) continue;
      if (row.type !== 'PLANNER_RESPONSE') continue;
      const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      if (!toolCalls.length) continue;
      const localGenerics = [];
      let hasFollowingBoundary = false;
      for (let j = i + 1; j < sortedRows.length; j++) {
        const next = sortedRows[j];
        if (boundaryTypes.has(next.type)) {
          hasFollowingBoundary = true;
          break;
        }
        if (next.type === 'GENERIC') localGenerics.push(next);
      }
      const claimedGenericSteps = new Set();
      const matchedSlots = new Set();
      // Pass 1: exact Antigravity trajectory step offset (`planner + 1 + idx`).
      for (let idx = 0; idx < toolCalls.length; idx++) {
        const expectedStep = row.step_index + 1 + idx;
        const exact = localGenerics.find(g => g.step_index === expectedStep && !claimedGenericSteps.has(g.step_index));
        if (!exact) continue;
        const callId = `step-${exact.step_index}`;
        claimedGenericSteps.add(exact.step_index);
        matchedSlots.add(idx);
        pairedStartCallIds.set(`${row.step_index}:${idx}`, callId);
        pairedEndCallIds.set(exact.step_index, callId);
      }
      // Pass 2: local FIFO fallback within this planner's own GENERIC block.
      const remainingGenerics = localGenerics.filter(g => !claimedGenericSteps.has(g.step_index));
      for (let idx = 0; idx < toolCalls.length; idx++) {
        if (matchedSlots.has(idx)) continue;
        const generic = remainingGenerics.shift();
        if (generic) {
          const callId = `step-${generic.step_index}`;
          claimedGenericSteps.add(generic.step_index);
          matchedSlots.add(idx);
          pairedStartCallIds.set(`${row.step_index}:${idx}`, callId);
          pairedEndCallIds.set(generic.step_index, callId);
        } else if (!hasFollowingBoundary && !rows.has(row.step_index + 1 + idx)) {
          // Active-tail tool call not yet persisted as a GENERIC row: use the
          // same deterministic `step-${stepIdx}` id live PreToolUse emits so
          // history and live streams merge without duplicate running rows.
          pairedStartCallIds.set(`${row.step_index}:${idx}`, `step-${row.step_index + 1 + idx}`);
        }
      }
    }
  }
  const items = [];
  let sampledTokens = 0;
  let compactStep = null;
  for (const row of sortedRows) {
    if (row.status && !['DONE', 'ERROR'].includes(row.status)) continue;
    const base = { id: `agy-step-${row.step_index}`, sequence: row.step_index, nativeStep: row.step_index,
      createdAt: row.created_at, timestamp: row.created_at };
    const eventItem = (suffix, event) => items.push({ ...base, id: `${base.id}${suffix}`, role: 'event', event });
    if (row.type === 'USER_INPUT') {
      const content = String(row.content || '');
      const input = userInput(content);
      compactStep = isAgyCompactInput(input) ? row.step_index : null;
      if (compactStep !== null) {
        eventItem('', contextCompactionEvent('agy', 'submitted', {
          commandName: 'compact', operationId: compactOperationId(nativeSessionId, compactStep),
        }));
      } else {
        const attachments = collectTranscriptAttachments({
          context: attachmentContext, text: input, messageId: `${nativeSessionId}:${base.id}`, local: localAttachments,
          nativeDir, nativeFiles: attachmentContext ? agyNativeAttachmentPaths(nativeDir, content, row.created_at) : [],
        });
        const omission = includeUserOmissions ? userInputOmission(row) : null;
        items.push({ ...base, role: 'user', text: input,
          ...(attachments.length ? { attachments } : {}), ...(omission ? { omission } : {}) });
      }
    } else if (row.type === 'CHECKPOINT' && row.status === 'DONE' && row.source === 'SYSTEM'
        && String(row.content || '').startsWith('# Resuming from a compaction')) {
      eventItem('', contextCompactionEvent('agy', 'completed', {
        operationId: compactOperationId(nativeSessionId, compactStep ?? row.step_index),
        ...(compactStep !== null ? { commandName: 'compact' } : {}),
      }));
      compactStep = null;
    } else if (row.type === 'ERROR_MESSAGE' && compactStep !== null) {
      eventItem('', contextCompactionEvent('agy', 'failed', {
        operationId: compactOperationId(nativeSessionId, compactStep), commandName: 'compact',
      }));
    } else if (row.type === 'PLANNER_RESPONSE') {
      compactStep = null;
      if (typeof row.thinking === 'string' && row.thinking) eventItem(':thinking', { type: 'agent.thinking', provider: 'agy', text: row.thinking.slice(0, 64000) });
      if (row.content) {
        const omission = plannerOmission(row);
        items.push({ ...base, role: 'assistant', text: String(row.content), model: row.model,
          ...(omission ? { omission } : {}) });
      }
      for (const [index, tool] of (Array.isArray(row.tool_calls) ? row.tool_calls : []).entries()) {
        const callId = (includeToolStarts && pairedStartCallIds.get(`${row.step_index}:${index}`))
          || tool.id || `${base.id}:tool-${index}`;
        if (includeToolStarts) eventItem(`:tool-${index}`, { type: 'agent.tool_call.start', provider: 'agy', callId,
          tool: tool.name || 'Tool', input: displaySafeToolInput(tool.args) });
      }
      if (Number.isFinite(row.input_tokens) || Number.isFinite(row.output_tokens)) {
        const count = value => Math.max(0, Number(value) || 0);
        const inputTokens = count(row.input_tokens) + count(row.cache_read_tokens), outputTokens = count(row.output_tokens);
        sampledTokens += inputTokens + outputTokens;
        eventItem(':usage', { type: 'agent.usage', provider: 'agy', sampledTokens,
          tokenUsage: { inputTokens, outputTokens, cacheReadInputTokens: count(row.cache_read_tokens) }, amountMicros: null, costSource: 'unsupported' });
      }
    } else if (row.type === 'GENERIC') {
      if (row.status && !['DONE', 'ERROR'].includes(row.status)) continue;
      // Both live scans and history renders key completed GENERIC rows on
      // `step-${row.step_index}` so history and live hooks merge cleanly.
      eventItem('', { type: 'agent.tool_call.end', provider: 'agy',
        callId: includeToolStarts ? (pairedEndCallIds.get(row.step_index) || `step-${row.step_index}`) : `step-${row.step_index}`,
        content: String(row.content || '').slice(0, 64000), isError: row.status === 'ERROR',
        ...(row.error ? { error: String(row.error) } : {}) });
    }
  }
  return items;
}

// The last model the conversation reported, or null. The runtime's own words
// on a resume: the CLI only names it in the hook payload of a turn, so a run
// that opens an existing conversation and sits idle would otherwise have no
// model to report until the next message.
export function agyTranscriptModel(text) {
  let model = null;
  for (const row of agyTranscriptRows(text).values()) {
    if (row.type === 'PLANNER_RESPONSE' && typeof row.model === 'string' && row.model.trim()) {
      model = row.model.trim();
    }
  }
  return model;
}

const MAX_HISTORY_TEXT_CHARS = 64000;
const MAX_HISTORY_THINKING_CHARS = 8192;
const MAX_HISTORY_TOOL_CONTENT_CHARS = 4096;
const MAX_HISTORY_PAGE_BYTES = 96000;

function sliceWellFormed(value, maxChars) {
  const text = String(value ?? '');
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function compactAgyHistoryItem(item, legacyText = false) {
  if (item.event) {
    if (item.event.type === 'agent.tool_call.end') {
      const content = typeof item.event.content === 'string'
        ? sliceWellFormed(item.event.content, MAX_HISTORY_TOOL_CONTENT_CHARS)
        : item.event.content;
      const error = typeof item.event.error === 'string'
        ? sliceWellFormed(item.event.error, MAX_HISTORY_TOOL_CONTENT_CHARS)
        : item.event.error;
      if (content === item.event.content && error === item.event.error) return item;
      return {
        ...item,
        event: {
          ...item.event,
          ...(typeof content === 'string' ? { content } : {}),
          ...(typeof error === 'string' ? { error } : {}),
        },
      };
    }
    if (item.event.type === 'agent.thinking' && typeof item.event.text === 'string') {
      const text = sliceWellFormed(item.event.text, MAX_HISTORY_THINKING_CHARS);
      return text === item.event.text
        ? item
        : { ...item, event: { ...item.event, text } };
    }
    return item;
  }
  if (legacyText && typeof item.text === 'string') {
    const text = sliceWellFormed(item.text, MAX_HISTORY_TEXT_CHARS);
    return text === item.text ? item : { ...item, text };
  }
  return item;
}

// Re-reading and re-parsing a large transcript on every older-page request
// burns CPU and stalls pagination. Cache the compacted timeline against the
// file's (path, size, mtimeMs) — the same contract as Claude history.
let cachedAgyTranscript = null;

function parsedAgyHistoryItemsFor(transcriptPath, size, mtimeMs, attachmentContext, localAttachments) {
  const cacheKey = transcriptAttachmentCacheKey(attachmentContext, localAttachments);
  if (cachedAgyTranscript
      && cachedAgyTranscript.transcriptPath === transcriptPath
      && cachedAgyTranscript.cacheKey === cacheKey
      && cachedAgyTranscript.size === size
      && cachedAgyTranscript.mtimeMs === mtimeMs) {
    return cachedAgyTranscript.items;
  }
  const nativeId = basename(dirname(dirname(dirname(transcriptPath))));
  const items = agyTranscriptItems(readFileSync(transcriptPath, 'utf8'), {
    nativeSessionId: nativeId, transcriptPath, attachmentContext, localAttachments, includeUserOmissions: true,
  }).map((item, sequence) => compactAgyHistoryItem({
    ...item,
    sequence,
    messageId: `${nativeId}:${item.id}`,
    ...(item.event ? { event: { ...item.event, eventId: `${nativeId}:${item.id}` } } : {}),
  }));
  cachedAgyTranscript = { transcriptPath, size, mtimeMs, items, cacheKey };
  return items;
}

export function readAgyConversationHistory(transcriptPath, { beforeCursor = null, limit = 50, historyVersion, historyBudget, stateDir, attachmentContext, localAttachments, ...options } = {}) {
  if (!transcriptPath || !existsSync(transcriptPath)) return emptyHistory({ historyVersion, limit, ...options });
  const stat = statSync(transcriptPath);
  if (stat.size > 32 * 1024 * 1024) throw new Error('Antigravity transcript exceeds the local history size limit');
  const all = parsedAgyHistoryItemsFor(transcriptPath, stat.size, stat.mtimeMs, attachmentContext, localAttachments);
  const nativeId = basename(dirname(dirname(dirname(transcriptPath))));
  const outcomes = stateDir ? readCompactionOutcomes(compactionStatePath(stateDir, nativeId)) : {};
  const resolved = Object.keys(outcomes).length
    ? new Set(all.filter(item => item.event?.phase === 'completed').map(item => item.event.operationId))
    : null;
  const end = beforeCursor != null && beforeCursor !== '' && Number.isFinite(Number(beforeCursor))
    ? Math.max(0, Math.min(all.length, Number(beforeCursor)))
    : all.length;
  const reader = plannerTextReader(transcriptPath, nativeId);
  function resolve(item) {
    if (item.omission) {
      const { omission, ...visible } = item;
      if (item.role === 'user') {
        if (historyVersion !== 2) return visible;
        const raw = reader.read(item.nativeStep, omission);
        return raw === null ? { ...visible, sourceIncomplete: true } : { ...visible, text: userInput(raw) };
      }
      const text = reader.read(item.nativeStep, omission);
      return text === null ? { ...visible, sourceIncomplete: true } : { ...visible, text };
    }
    const phase = outcomes[item.nativeStep];
    if (item.event?.phase === 'submitted' &&
        ['failed', 'aborted'].includes(phase) && !resolved?.has(item.event.operationId)) {
      const event = agyCompactionOutcome(nativeId, item.nativeStep, phase);
      item = { ...item, messageId: event.eventId, event };
    }
    return item;
  }
  try {
    if (historyVersion === 2) return versionedHistory(all, end, Math.min(100, Math.max(1, Number(limit) || 50)), options, resolve, historyBudget);
    const minimum = Math.max(0, end - Math.min(100, Math.max(1, Number(limit) || 50)));
    const messages = [];
    let bytes = 0, start = end;
    for (let i = end - 1; i >= minimum; i--) {
      const item = compactAgyHistoryItem(resolve(all[i]), true);
      const size = Buffer.byteLength(JSON.stringify(item));
      if (messages.length && bytes + size > MAX_HISTORY_PAGE_BYTES) break;
      messages.unshift(item); bytes += size; start = i;
    }
    return { messages, nextCursor: start ? String(start) : null, hasMore: start > 0 };
  } finally { reader.close(); }
}
