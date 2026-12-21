import { createHash } from 'node:crypto';
import { stripAttachmentPromptMarkers } from '../attachments/transcriptAttachments.js';

export const historyPageBytes = 96 * 1024;
// Leave room for the session fields, request correlation and supervisor annotations.
export const historyItemsBytes = historyPageBytes - 4096;
const chunkBytes = 48 * 1024;
const maxInitialDialogueBackfill = 150;
const encodedSize = item => Buffer.byteLength(JSON.stringify(item));
const visibleBody = item => ['user', 'assistant'].includes(item.role) &&
  !item.commandOutput && !item.commandName && typeof item.text === 'string';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const messageIdOf = item => item?.messageId ?? item?.id;
const parsedHistoryCache = new Map();

export function createHistoryCache(runtime) {
  return (path, { size, mtimeMs, ino }, parse) => {
    const key = `${runtime}\0${path}`;
    const existing = parsedHistoryCache.get(key);
    parsedHistoryCache.delete(key);
    const entry = existing?.size === size && existing.mtimeMs === mtimeMs && existing.ino === ino
      ? existing
      : { size, mtimeMs, ino, value: parse() };
    parsedHistoryCache.set(key, entry);
    if (parsedHistoryCache.size > 16) parsedHistoryCache.delete(parsedHistoryCache.keys().next().value);
    return entry.value;
  };
}

function isInterruptMarker(text) {
  return /^\[\s*request interrupted by user(?: and no further input requested)?\s*\]$/i.test(text.trim());
}

function isVisibleDialogue(item) {
  const text = String(item.text ?? '').trim();
  return ['user', 'assistant'].includes(item.role) && !item.event && !item.commandOutput &&
    !isInterruptMarker(text) && Boolean(text || item.attachments?.length);
}
export function isOutlineUserItem(item) {
  const text = String(item?.text ?? '');
  return item?.role === 'user' && !item.event && !item.commandOutput &&
    !isInterruptMarker(text) && Boolean(text.trim() || item.attachments?.length || item.omission || item.bodyRef);
}

function formatOutlinePreview(text) {
  const trimmed = stripAttachmentPromptMarkers(String(text ?? '')).trim().replace(/\s+/g, ' ');
  return trimmed.slice(0, 120).replace(/[\uD800-\uDBFF]$/, '').toWellFormed();
}

export function buildHistoryOutline(all, options, resolve = item => item, budget = historyItemsBytes) {
  const turns = [];
  for (const [index, item] of all.entries()) {
    if (item.role !== 'user' || !messageIdOf(item)) continue;
    const attachments = item.attachments ?? [];
    const summary = options.attachmentSummary?.(item) ?? {
      count: attachments.length,
      firstName: attachments[0]?.filename ?? attachments[0]?.name ?? null,
    };
    if (isOutlineUserItem(item) || (summary.count && isOutlineUserItem({ ...item, attachments: [{}] }))) {
      turns.push({ index, summary });
    }
  }
  const offset = Math.max(0, Math.min(turns.length, Math.trunc(Number(options.offset) || 0)));
  const limit = Math.max(1, Math.min(250, Math.trunc(Number(options.limit) || 250)));
  const items = [];
  let used = 2;
  for (let index = offset; index < turns.length && items.length < limit; index++) {
    const { index: entryIndex, summary } = turns[index];
    const item = all[entryIndex];
    const resolved = item.omission ? resolve(item) : item;
    const anchor = {
      turnIndex: index + 1,
      messageId: messageIdOf(item),
      entryIndex,
      createdAt: item.createdAt ?? null,
      preview: formatOutlinePreview(resolved.sourceIncomplete ? item.text : resolved.text),
      hasAttachments: summary.count > 0,
      attachmentCount: summary.count,
      firstAttachmentName: summary.firstName,
    };
    const size = encodedSize(anchor) + (items.length ? 1 : 0);
    if (used + size > budget) {
      if (!items.length) throw new Error('History outline record exceeds the page budget');
      break;
    }
    items.push(anchor);
    used += size;
  }
  const next = offset + items.length;
  const hasMore = next < turns.length;
  return {
    historyVersion: 2,
    outline: { totalTurns: turns.length, offset, hasMore, nextOffset: hasMore ? next : null, items },
  };
}

function isAroundRequest(options) {
  return Boolean(options?.aroundMessageId || options?.aroundIndex != null);
}

export function isInitialHistoryRead(options) {
  return !options?.beforeCursor && (options?.historyVersion !== 2 ||
    (options.afterCursor == null && !options.outline && !options.body && !isAroundRequest(options)));
}

function navigationPage(all, start, end, messages) {
  const hasNewer = end < all.length;
  return {
    historyVersion: 2,
    windowMode: hasNewer ? 'anchored' : 'live',
    messages,
    nextCursor: start > 0 ? String(start) : null,
    hasMore: start > 0,
    afterCursor: hasNewer ? String(end) : null,
    hasNewer,
  };
}

export function buildForwardHistoryPage(all, { afterCursor, limit = 50 }, resolve = item => item, budget = historyItemsBytes) {
  const cursor = Number(afterCursor);
  if (!Number.isSafeInteger(cursor) || afterCursor === '') throw new Error('Invalid history after cursor');
  const start = Math.min(all.length, Math.max(0, cursor));
  const pageSize = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 50)));
  const messages = [];
  let end = start, used = 2;
  while (end < all.length && messages.length < pageSize) {
    const item = projectHistoryItem(resolve(all[end]), budget - 2);
    const size = encodedSize(item) + (messages.length ? 1 : 0);
    if (used + size > budget) break;
    messages.push(item);
    end++;
    used += size;
  }
  return navigationPage(all, start, end, messages);
}

export function buildAnchoredHistoryWindow(all, { aroundMessageId, aroundIndex, limit = 50 }, resolve = item => item, budget = historyItemsBytes) {
  const pageSize = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 50)));
  const index = Number.isSafeInteger(aroundIndex) && aroundIndex >= 0 && aroundIndex < all.length
    ? aroundIndex : -1;
  const anchor = !aroundMessageId || (index >= 0 && messageIdOf(all[index]) === aroundMessageId)
    ? index : all.findIndex(item => messageIdOf(item) === aroundMessageId);
  if (anchor < 0) {
    if (aroundMessageId) {
      return { historyVersion: 2, anchorFound: false, anchorMessageId: aroundMessageId, messages: [] };
    }
    const page = versionedHistory(all, all.length, pageSize, null, resolve, budget);
    return { ...page, windowMode: 'live', afterCursor: null, hasNewer: false };
  }

  const target = projectHistoryItem(resolve(all[anchor]), budget - 2);
  const messages = [target];
  let start = anchor, end = anchor + 1, used = encodedSize(target) + 2;
  function extend(after, quota, maximumBytes) {
    let bytes = 0;
    while (quota > 0 && messages.length < pageSize && (after ? end < all.length : start > 0)) {
      const item = projectHistoryItem(resolve(all[after ? end : start - 1]), budget - 2);
      const size = encodedSize(item) + 1;
      if (used + size > budget || bytes + size > maximumBytes) break;
      if (after) {
        messages.push(item);
        end++;
      } else {
        messages.unshift(item);
        start--;
      }
      bytes += size;
      used += size;
      quota--;
    }
  }

  extend(true, Math.ceil(pageSize * 0.65), budget * 0.7);
  extend(false, pageSize - messages.length, budget);
  if (start === 0) extend(true, pageSize - messages.length, budget);
  return { ...navigationPage(all, start, end, messages), anchorFound: true, anchorMessageId: messageIdOf(target) };
}

export function emptyHistory(options) {
  if (options?.historyVersion === 2 && (options.outline || isAroundRequest(options) || options.afterCursor != null)) {
    return versionedHistory([], 0, options.limit ?? 50, options);
  }
  return { messages: [], nextCursor: null, hasMore: false };
}

let cachedBody;
function bodyBytes(item) {
  const id = item.messageId ?? item.id;
  if (cachedBody?.id === id && cachedBody.text === item.text) return cachedBody;
  const bytes = Buffer.from(item.text);
  cachedBody = { id, text: item.text, bytes, revision: digest(bytes) };
  return cachedBody;
}

export function historyBodyChunk(item, { messageId, sha256, offset }) {
  if (!item || !visibleBody(item) || item.sourceIncomplete || !Number.isSafeInteger(offset) ||
      offset < 0 || (item.messageId ?? item.id) !== messageId) throw new Error('History body unavailable');
  const { bytes, revision } = bodyBytes(item);
  if (!bytes.length || bytes.length > 32 * 1024 * 1024 || offset >= bytes.length)
    throw new Error('Invalid history body range');
  if ((sha256 && revision !== sha256) || (!sha256 && offset !== 0)) throw new Error('History body changed');
  return { historyVersion: 2, bodyChunk: { messageId, sha256: revision, byteLength: bytes.length,
    offset, data: bytes.subarray(offset, offset + chunkBytes).toString('base64') } };
}

export function projectHistoryItem(item, budget = historyItemsBytes) {
  if (encodedSize(item) <= budget) return item;
  if (item.attachments?.some(a => a.previewDataUrl)) {
    item = { ...item, attachments: item.attachments.map(a => ({ ...a, previewDataUrl: null })) };
    if (encodedSize(item) <= budget) return item;
  }
  if (visibleBody(item)) {
    const { bytes, revision } = bodyBytes(item);
    const preview = Buffer.allocUnsafe(Math.min(4096, bytes.length));
    const written = preview.write(item.text);
    const prefix = preview.toString('utf8', 0, written);
    item = { ...item, text: prefix.trim() ? prefix : '…',
      bodyRef: { messageId: item.messageId ?? item.id, byteLength: bytes.length, sha256: revision } };
    if (encodedSize(item) <= budget) return item;
  }
  throw new Error('History record metadata exceeds the page budget');
}

export function versionedHistory(all, end, limit, bodyOrOptions, resolve = item => item, budget = historyItemsBytes) {
  const options = bodyOrOptions?.messageId ? { body: bodyOrOptions } : bodyOrOptions ?? {};
  const { body, outline, afterCursor, beforeCursor } = options;
  if (body) {
    const item = all.find(item => item.messageId === body.messageId);
    return historyBodyChunk(item && resolve(item), body);
  }
  if (outline) return buildHistoryOutline(all, outline, resolve, budget);
  if (isAroundRequest(options)) return buildAnchoredHistoryWindow(all, { ...options, limit }, resolve, budget);
  if (afterCursor != null) return buildForwardHistoryPage(all, { afterCursor, limit }, resolve, budget);
  const messages = [];
  let start = Math.trunc(end), used = 2, hasDialogue = false;
  const backfill = options.ensureDialogue === true && beforeCursor == null && start === all.length;
  const maxItems = backfill ? limit + maxInitialDialogueBackfill : limit;
  while (start > 0 && messages.length < maxItems) {
    if (messages.length >= limit && hasDialogue) break;
    const item = projectHistoryItem(resolve(all[start - 1]), budget - 2);
    const size = encodedSize(item) + (messages.length ? 1 : 0);
    if (used + size > budget) break;
    messages.unshift(item);
    start--;
    used += size;
    if (backfill && !hasDialogue) hasDialogue = isVisibleDialogue(item);
  }
  return { historyVersion: 2, messages, nextCursor: start ? String(start) : null, hasMore: start > 0 };
}
