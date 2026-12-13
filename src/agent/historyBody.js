import { createHash } from 'node:crypto';

export const historyPageBytes = 96 * 1024;
// Leave room for the session fields, request correlation and supervisor annotations.
export const historyItemsBytes = historyPageBytes - 4096;
const chunkBytes = 48 * 1024;
const encodedSize = item => Buffer.byteLength(JSON.stringify(item));
const visibleBody = item => ['user', 'assistant'].includes(item.role) &&
  !item.commandOutput && !item.commandName && typeof item.text === 'string';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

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

export function versionedHistory(all, end, limit, body, resolve = item => item, budget = historyItemsBytes) {
  if (body) {
    const item = all.find(item => item.messageId === body.messageId);
    return historyBodyChunk(item && resolve(item), body);
  }
  const messages = [];
  let start = Math.trunc(end), used = 0;
  while (start > 0 && messages.length < limit) {
    const item = projectHistoryItem(resolve(all[start - 1]), budget);
    const size = encodedSize(item) + 1;
    if (messages.length && used + size > budget) break;
    messages.unshift(item);
    start--;
    used += size;
  }
  return { historyVersion: 2, messages, nextCursor: start ? String(start) : null, hasMore: start > 0 };
}
