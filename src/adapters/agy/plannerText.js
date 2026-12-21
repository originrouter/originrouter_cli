import Database from 'better-sqlite3';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const maxPayload = 32 * 1024 * 1024;
// Omission objects belong to one parsed transcript snapshot. Keep only a
// bounded set of successful reads and never cache a missing/locked row.
const restored = new Map();
let cachedBytes = 0;
function remember(omission, text, size, source) {
  const capacity = 4 * 1024 * 1024;
  if (size > capacity) return;
  if (restored.has(omission)) {
    cachedBytes -= restored.get(omission).size;
    restored.delete(omission);
  }
  while (cachedBytes + size > capacity || restored.size >= 128) {
    const oldest = restored.keys().next().value;
    cachedBytes -= restored.get(oldest).size;
    restored.delete(oldest);
  }
  restored.set(omission, { text, size, source });
  cachedBytes += size;
}
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function contentOmission(row, type) {
  if (row.type !== type || row.status !== 'DONE' ||
      !Array.isArray(row.truncated_fields) || !row.truncated_fields.includes('content') ||
      typeof row.content !== 'string') return null;
  const match = /\n<truncated ([1-9]\d{0,8}) bytes>\n/.exec(row.content);
  if (!match) return null;
  return { createdAt: row.created_at, head: row.content.slice(0, match.index), tail: row.content.slice(match.index + match[0].length),
    missing: Number(match[1]) };
}

export function plannerOmission(row) {
  return contentOmission(row, 'PLANNER_RESPONSE');
}

export function userInputOmission(row) {
  const omission = contentOmission(row, 'USER_INPUT');
  return omission && { ...omission, type: 'USER_INPUT' };
}

// Index byte ranges, not the full log or its private tool/thinking fields.
// Reuse one immutable file snapshot across page and chunk requests.
let fullIndex;
function fullPlannerIndex(fd, path, stat) {
  const stamp = `${path}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  if (fullIndex?.stamp === stamp) return fullIndex;
  const positions = new Map();
  let start = 0, parts = [];
  function finish(end) {
    const length = end - start;
    if (length && length <= maxPayload) {
      try {
        const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
        const row = JSON.parse(utf8.decode(line));
        if (Number.isSafeInteger(row.step_index)) {
          if (['PLANNER_RESPONSE', 'USER_INPUT'].includes(row.type) && row.status === 'DONE' &&
              !row.truncated_fields?.includes('content')) {
            positions.set(row.step_index, { start, length });
          } else {
            positions.delete(row.step_index);
          }
        }
      } catch { /* Incomplete or malformed log record. */ }
    }
    parts = [];
    start = end + 1;
  }
  for (let offset = 0; offset < stat.size;) {
    const block = Buffer.allocUnsafe(Math.min(256 * 1024, stat.size - offset));
    const count = readSync(fd, block, 0, block.length, offset);
    if (!count) throw new Error('Full transcript changed during read');
    const bytes = block.subarray(0, count);
    let pos = 0;
    while (pos < count) {
      const newline = bytes.indexOf(10, pos);
      const end = newline < 0 ? count : newline;
      if (offset + end - start <= maxPayload) parts.push(bytes.subarray(pos, end));
      else parts = [];
      if (newline < 0) break;
      finish(offset + newline);
      pos = newline + 1;
    }
    offset += count;
  }
  if (start < stat.size) finish(stat.size);
  fullIndex = { stamp, positions };
  return fullIndex;
}

// Only length-delimited field 20 (planner) and its field 1 (visible text)
// are interpreted. Skip other fields without decoding their contents.
function bytesField(bytes, wanted) {
  let pos = 0, found;
  function varint() {
    let value = 0;
    for (let i = 0; i < 10 && pos < bytes.length; i++) {
      const b = bytes[pos++];
      value += (b & 127) * 2 ** (7 * i);
      if (b < 128) return value;
    }
    throw new Error('Invalid protobuf varint');
  }
  while (pos < bytes.length) {
    const key = varint(), wire = key % 8, field = Math.floor(key / 8);
    if (!Number.isSafeInteger(key) || field < 1) throw new Error('Invalid protobuf key');
    if (wire === 0) { varint(); continue; }
    const length = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
    if (!Number.isSafeInteger(length) || length < 0 || length > bytes.length - pos)
      throw new Error('Invalid protobuf field');
    if (field === wanted && wire === 2) {
      if (found) throw new Error('Ambiguous protobuf field');
      found = bytes.subarray(pos, pos + length);
    }
    pos += length;
  }
  return found;
}

export function plannerTextReader(transcriptPath, nativeId) {
  let db, statement, fullFd, index, fullChecked = false, opened = false;
  const folder = transcriptPath && dirname(dirname(dirname(transcriptPath)));
  const scoped = folder && /^[\w-]{1,191}$/.test(nativeId) &&
    basename(folder) === nativeId && basename(dirname(folder)) === 'brain' &&
    join(folder, '.system_generated', 'logs', 'transcript.jsonl') === transcriptPath;
  function readFull(step, omission) {
    if (!fullChecked) {
      fullChecked = true;
      const path = join(dirname(transcriptPath), 'transcript_full.jsonl');
      fullFd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const stat = fstatSync(fullFd);
      if (stat.isFile()) index = fullPlannerIndex(fullFd, path, stat);
    }
    const range = index?.positions.get(step);
    if (!range) return null;
    const cached = restored.get(omission);
    if (cached?.source === index.stamp) return cached.text;
    const line = Buffer.allocUnsafe(range.length);
    if (readSync(fullFd, line, 0, range.length, range.start) !== range.length) return null;
    const row = JSON.parse(utf8.decode(line));
    if (row.step_index !== step || row.type !== (omission.type ?? 'PLANNER_RESPONSE') || row.status !== 'DONE' ||
        row.truncated_fields?.includes('content') || (omission.createdAt && row.created_at !== omission.createdAt) ||
        typeof row.content !== 'string' || !row.content.isWellFormed()) return null;
    return row.content;
  }
  function open() {
    opened = true;
    db = new Database(join(dirname(dirname(folder)), 'conversations', nativeId + '.db'),
      { readonly: true, fileMustExist: true, timeout: 0 });
    if (db.pragma('user_version', { simple: true }) !== 1) return;
    const owners = db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 2').all();
    if (owners.length !== 1 || owners[0].cascade_id !== nativeId) return;
    statement = db.prepare(`SELECT step_payload FROM steps WHERE idx=? AND step_type=15
      AND step_format=0 AND status IN (3,5) AND length(step_payload) BETWEEN 1 AND ?`);
  }
  return {
    read(step, omission) {
      if (!scoped || !Number.isSafeInteger(step) || step < 0) return null;
      const size = Buffer.byteLength(omission.head) + omission.missing + Buffer.byteLength(omission.tail);
      if (size > maxPayload) return null;
      function matches(text) {
        return text != null && text.startsWith(omission.head) && text.endsWith(omission.tail) &&
          Buffer.byteLength(text) === size;
      }
      try {
        const text = readFull(step, omission);
        if (matches(text)) {
          if (restored.get(omission)?.source !== index.stamp) remember(omission, text, size, index.stamp);
          return text;
        }
      } catch { /* Missing, concurrently written, or unreadable full transcript. */ }
      if (omission.type === 'USER_INPUT') return null;
      try {
        const cached = restored.get(omission);
        if (cached?.source === 'sqlite') return cached.text;
        if (!opened) open();
        const payload = statement?.get(step, maxPayload)?.step_payload;
        const planner = payload && bytesField(payload, 20);
        const body = planner && bytesField(planner, 1);
        if (!body || body.length !== size) return null;
        const text = utf8.decode(body);
        if (!matches(text)) return null;
        remember(omission, text, size, 'sqlite');
        return text;
      } catch { return null; }
    },
    close() {
      if (fullFd !== undefined) closeSync(fullFd);
      db?.close();
    },
  };
}
