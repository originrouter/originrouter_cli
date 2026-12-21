import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { AgyAdapter } from '../src/adapters/agyAdapter.js';
import { agyTranscriptPath, readAgyConversationHistory } from '../src/adapters/agy/history.js';
import { readClaudeConversationHistory } from '../src/runtime/claudeConversationHistory.js';
import { readCodexConversationHistory } from '../src/adapters/codex/jsonlScanner.js';
import { buildAnchoredHistoryWindow, buildForwardHistoryPage, buildHistoryOutline,
  historyItemsBytes, historyPageBytes, isOutlineUserItem, versionedHistory } from '../src/agent/historyBody.js';

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'history-body-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const transcriptReaders = [
  ['Claude', readClaudeConversationHistory, text => ({ uuid: 'm', type: 'assistant', message: { role: 'assistant', content: text } })],
  ['Codex', readCodexConversationHistory, text => ({ type: 'event_msg', payload: { type: 'agent_message', message: text } })],
  ['AGY', readAgyConversationHistory, text => ({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: text })],
];

test('initial dialogue backfill resumes from the actual page boundary', () => {
  const messages = [
    { messageId: 'older', role: 'assistant', text: 'previous answer' },
    { messageId: 'context', role: 'user', text: 'question' },
    { messageId: 'stop', role: 'user', text: '[Request interrupted by user and no further input requested]' },
    { messageId: 'command', role: 'assistant', text: 'status', commandOutput: true },
    ...Array.from({ length: 52 }, (_, index) => ({ messageId: `tool-${index}`, role: 'event' })),
  ];
  const page = versionedHistory(messages, messages.length, 50, { ensureDialogue: true });
  assert.deepEqual(page.messages, messages.slice(1));
  assert.equal(page.nextCursor, '1');
  assert.equal(page.hasMore, true);
  const older = versionedHistory(messages, Number(page.nextCursor), 50, { beforeCursor: page.nextCursor });
  assert.deepEqual(older.messages, messages.slice(0, 1));
  assert.equal(older.hasMore, false);

  const tools = Array.from({ length: 300 }, (_, index) => ({ messageId: index, role: 'event', text: 'x'.repeat(100) }));
  const bounded = versionedHistory(tools, tools.length, 50, { ensureDialogue: true });
  assert.equal(bounded.messages.length, 200);
  assert.equal(bounded.nextCursor, '100');
  const budget = 1024;
  const limited = versionedHistory(tools, tools.length, 50, { ensureDialogue: true }, undefined, budget);
  assert.ok(Buffer.byteLength(JSON.stringify(limited.messages)) <= budget);
  assert.equal(limited.nextCursor, String(tools.length - limited.messages.length));
});

for (const [name, read, row] of transcriptReaders) {
  test(name + ' negotiates full inline text and revision-scoped chunks', t => {
    const file = join(temporary(t), 'transcript.jsonl');
    const options = { historyVersion: 2 };
    const inline = 'a'.repeat(87275);
    writeFileSync(file, JSON.stringify(row(inline)));
    assert.equal(read(file, options).messages[0].text, inline);
    assert.ok(read(file).messages[0].text.length < inline.length);
    const text = '换行\\\n"😀'.repeat(14500);
    writeFileSync(file, JSON.stringify(row(text)));
    const page = read(file, options);
    const { bodyRef, text: preview } = page.messages[0];
    assert.ok(text.startsWith(preview));
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= historyPageBytes);
    const bytes = Buffer.from(text), parts = [];
    for (let offset = 0; offset < bytes.length;) {
      const { bodyChunk } = read(file, { ...options, body: { ...bodyRef, offset } });
      assert.equal(bodyChunk.sha256, createHash('sha256').update(bytes).digest('hex'));
      assert.equal(bodyChunk.byteLength, bytes.length);
      assert.equal(bodyChunk.offset, offset);
      const part = Buffer.from(bodyChunk.data, 'base64');
      assert.ok(part.length > 0);
      parts.push(part);
      offset += part.length;
    }
    assert.deepEqual(Buffer.concat(parts), bytes);
    for (const change of [{ sha256: 'invalid' }, { offset: -1 }, { offset: bytes.length }, { messageId: 'other' }]) {
      assert.throws(() => read(file, { ...options, body: { ...bodyRef, offset: 0, ...change } }));
    }
  });
}

test('outline filters out items that are not visible user turns and preserves stable entry indices', () => {
  const user = { role: 'user', text: 'hello' };
  for (const change of [
    { event: {} }, { role: 'assistant' }, { commandOutput: true },
    { text: '  [ Request interrupted by user ] ' }, { text: '  ' },
  ]) {
    assert.equal(isOutlineUserItem({ ...user, ...change }), false);
  }
  const rows = [
    { ...user, messageId: 'first', text: '  中文\n 问题 ' },
    { role: 'event', messageId: 'event' },
    { ...user, messageId: 'attachment', text: '', attachments: [{ name: 'report.pdf' }] },
    { ...user, messageId: 'omitted', text: '', omission: {} },
    { ...user, messageId: 'ref', text: '', bodyRef: {} },
    { ...user, messageId: 'emoji', text: '中'.repeat(119) + '😀' },
  ];
  const resolved = [];
  const { outline } = buildHistoryOutline(rows, { offset: 1 }, item => {
    resolved.push(item.messageId);
    return { ...item, text: 'recovered text' };
  });
  assert.equal(outline.totalTurns, 5);
  assert.deepEqual(outline.items.map(item => [item.turnIndex, item.entryIndex, item.preview]), [
    [2, 2, ''], [3, 3, 'recovered text'], [4, 4, ''], [5, 5, '中'.repeat(119)],
  ]);
  assert.equal(outline.items[0].firstAttachmentName, 'report.pdf');
  assert.deepEqual(resolved, ['omitted']);
  assert.equal(buildHistoryOutline(rows, { limit: 1 }).outline.items[0].preview, '中文 问题');
});

test('outline pages obey the 92 KiB budget and resume at the next turn', () => {
  const rows = Array.from({ length: 250 }, (_, index) => ({
    role: 'user', messageId: String(index), text: '中'.repeat(120),
  }));
  const first = buildHistoryOutline(rows, {}).outline;
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, first.items.length);
  assert.ok(Buffer.byteLength(JSON.stringify(first.items)) <= historyItemsBytes);
  const second = buildHistoryOutline(rows, { offset: first.nextOffset }).outline;
  assert.equal(second.hasMore, false);
  assert.equal(second.items[0].turnIndex, first.nextOffset + 1);
  assert.equal(first.items.length + second.items.length, rows.length);
});

test('anchored and newer pages stay contiguous, prioritize the anchor, and reach live mode', () => {
  const rows = Array.from({ length: 60 }, (_, index) => ({
    role: 'user', messageId: String(index), text: 'turn ' + index,
  }));
  const around = (aroundMessageId, aroundIndex, limit = 10) =>
    buildAnchoredHistoryWindow(rows, { aroundMessageId, aroundIndex, limit });
  const first = around('0', 0);
  assert.deepEqual(first.messages, rows.slice(0, 10));
  assert.equal(first.nextCursor, null);
  assert.equal(first.afterCursor, '10');
  const middle = around('29', 3);
  assert.deepEqual(middle.messages, rows.slice(27, 37));
  assert.equal(middle.anchorMessageId, '29');
  assert.equal(middle.nextCursor, '27');
  assert.deepEqual(around('29', 29, 1).messages, rows.slice(29, 30));
  assert.equal(around('59', 59).windowMode, 'live');
  assert.equal(middle.anchorFound, true);
  for (const index of [3, 100]) {
    assert.deepEqual(around('deleted', index), {
      historyVersion: 2, anchorFound: false, anchorMessageId: 'deleted', messages: [],
    });
  }
  assert.deepEqual(around(null, 100).messages, rows.slice(-10));
  let afterCursor = middle.afterCursor;
  const append = [];
  while (afterCursor != null) {
    const page = buildForwardHistoryPage(rows, { afterCursor, limit: 10 });
    append.push(...page.messages);
    afterCursor = page.afterCursor;
    assert.equal(page.hasNewer, afterCursor != null);
    assert.equal(page.windowMode, afterCursor == null ? 'live' : 'anchored');
  }
  assert.deepEqual(append, rows.slice(37));
  const large = [{ role: 'user', messageId: 'huge', text: '中'.repeat(92000) }, ...rows];
  const tight = buildAnchoredHistoryWindow(large, { aroundIndex: 0, limit: 10 });
  assert.equal(tight.messages[0].bodyRef.messageId, 'huge');
  assert.ok(Buffer.byteLength(JSON.stringify(tight.messages)) <= historyItemsBytes);
});

for (const [name, read, row] of [
  ['Claude', readClaudeConversationHistory, text => ({ uuid: 'u', type: 'user', message: { role: 'user', content: text } })],
  ['Codex', readCodexConversationHistory, text => ({ type: 'event_msg', payload: { type: 'user_message', message: text } })],
  ['AGY', readAgyConversationHistory, text => ({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: text })],
]) {
  test(name + ' serves outline and regular history for the same transcript snapshot', async t => {
    const file = join(temporary(t), 'transcript.jsonl');
    writeFileSync(file, JSON.stringify(row('find me')));
    const options = { historyVersion: 2 };
    const [page, { outline }] = await Promise.all([
      Promise.resolve().then(() => read(file, options)),
      Promise.resolve().then(() => read(file, { ...options, outline: {} })),
    ]);
    const [anchor] = outline.items;
    assert.equal(anchor.preview, 'find me');
    assert.equal(anchor.messageId, page.messages[0].messageId);
    assert.deepEqual(read(file, { ...options, aroundMessageId: anchor.messageId }).messages, page.messages);
  });
}

test('AGY outline reads the matching full USER_INPUT record before taking the preview', t => {
  const home = temporary(t), path = agyTranscriptPath('huge-user', home);
  mkdirSync(dirname(path), { recursive: true });
  const fullPath = join(dirname(path), 'transcript_full.jsonl');
  const row = { step_index: 1, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-12T03:15:23Z' };
  const head = '<USER_REQUEST>短';
  const middle = '问😀'.repeat(28000);
  const tail = '末</USER_REQUEST>';
  writeFileSync(path, JSON.stringify({ ...row, truncated_fields: ['content'],
    content: head + '\n<truncated ' + Buffer.byteLength(middle) + ' bytes>\n' + tail }));
  const read = () => readAgyConversationHistory(path, { historyVersion: 2, outline: {} }).outline.items[0];
  assert.match(read().preview, /<truncated /);
  writeFileSync(fullPath, JSON.stringify({ ...row, type: 'PLANNER_RESPONSE', content: head + middle + tail }));
  assert.match(read().preview, /<truncated /);
  writeFileSync(fullPath, JSON.stringify({ ...row, content: head + middle + tail }));
  assert.equal(read().preview, ('短' + middle).slice(0, 120).toWellFormed().replace(/\uFFFD$/, ''));
  const page = readAgyConversationHistory(path, { historyVersion: 2 });
  assert.equal(page.messages[0].bodyRef.messageId, read().messageId);
  assert.match(readAgyConversationHistory(path).messages[0].text, /<truncated /);
});

test('thumbnails give way to their attachment refs and pages keep a contiguous cursor', () => {
  const item = { messageId: 'a', role: 'assistant', text: 'hello', attachments: [
    { attachmentId: 'att_1', previewDataUrl: 'x'.repeat(150000), localPath: 'fixture' },
  ] };
  const record = versionedHistory([item], 1, 1).messages[0];
  assert.deepEqual(record.attachments, [{ attachmentId: 'att_1', previewDataUrl: null, localPath: 'fixture' }]);
  assert.equal(item.attachments[0].previewDataUrl.length, 150000);
  const rows = [0, 1, 2].map(i => ({ role: 'user', messageId: String(i), text: 'x'.repeat(80000) }));
  const page = versionedHistory(rows, 3, 50);
  assert.equal(page.nextCursor, '2');
  assert.equal(page.messages[0].messageId, '2');
  assert.equal(versionedHistory(rows, Number(page.nextCursor), 50).messages[0].messageId, '1');
});

function field(number, value) {
  function varint(n) {
    const out = [];
    while (n >= 128) { out.push(128 + n % 128); n = Math.floor(n / 128); }
    return Buffer.from([...out, n]);
  }
  return Buffer.concat([varint(number * 8 + 2), varint(value.length), value]);
}

test('AGY live and history recover only the matching full JSONL planner content without SQLite', t => {
  const home = temporary(t), id = 'json-history';
  const path = agyTranscriptPath(id, home), full = join(dirname(path), 'transcript_full.jsonl');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  const adapter = new AgyAdapter({ args: ['--conversation', id], home, cwd: home });
  t.after(() => adapter.cleanup());
  const middle = '表😀'.repeat(40000);
  const text = 'head' + middle + 'tail';
  const row = { type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 9, created_at: '2026-12-12T03:15:23Z' };
  appendFileSync(path, JSON.stringify({ ...row, truncated_fields: ['content'],
    content: 'head\n<truncated ' + Buffer.byteLength(middle) + ' bytes>\ntail' }) + '\n');
  const live = () => adapter.scanStructuredEvents().filter(e => e.type === 'agent.text');
  const page = () => readAgyConversationHistory(path, { historyVersion: 2 }).messages[0];
  assert.deepEqual(live(), []);
  const record = { ...row, content: text, thinking: 'private' };
  const wrongRows = [
    { step_index: 8 }, { type: 'USER_INPUT' }, { status: 'RUNNING' }, { created_at: 'other' },
    { content: 'fail' + middle + 'tail' }, { content: 'head' + middle + 'fail' },
    { content: 'headtail' }, { truncated_fields: ['content'] },
  ];
  for (const change of wrongRows) {
    writeFileSync(full, JSON.stringify({ ...record, ...change }));
    assert.equal(page().sourceIncomplete, true);
  }
  const serialized = JSON.stringify(record);
  writeFileSync(full, '{"incomplete":\n' + serialized.slice(0, -1));
  assert.equal(page().sourceIncomplete, true);
  appendFileSync(full, '}\n');
  const digest = createHash('sha256').update(text).digest('hex');
  const [event] = live();
  assert.equal(event.bodyRef.sha256, digest);
  assert.equal(event.eventId, id + ':agy-step-9');
  assert.deepEqual(live(), []);
  const message = page();
  assert.equal(message.bodyRef.sha256, digest);
  assert.equal(message.thinking, undefined);
  const { bodyChunk } = readAgyConversationHistory(path, { historyVersion: 2, body: {
    messageId: message.messageId, offset: 0, sha256: digest,
  } });
  assert.deepEqual(Buffer.from(bodyChunk.data, 'base64'), Buffer.from(text).subarray(0, 48 * 1024));
});

test('AGY only recovers a matching committed visible planner field and emits a late step once', t => {
  const home = temporary(t), id = 'native';
  const path = agyTranscriptPath(id, home);
  mkdirSync(dirname(path), { recursive: true });
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir);
  const head = 'head', tail = 'tail', middle = '🔍表格';
  const row = { type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 2, truncated_fields: ['content'],
    content: head + '\n<truncated ' + Buffer.byteLength(middle) + ' bytes>\n' + tail };
  writeFileSync(path, JSON.stringify({ ...row, step_index: 1 }) + '\n');
  const adapter = new AgyAdapter({ args: ['--conversation', id], home, cwd: home });
  t.after(() => adapter.cleanup());
  appendFileSync(path, JSON.stringify(row) + '\n');
  const live = () => adapter.scanStructuredEvents().filter(event => event.type === 'agent.text');
  assert.deepEqual(live(), []);
  const current = () => readAgyConversationHistory(path, { historyVersion: 2 }).messages.at(-1);
  assert.equal(current().sourceIncomplete, true);
  const db = new Database(join(dir, id + '.db'));
  t.after(() => db.close());
  db.exec(`PRAGMA user_version=1; CREATE TABLE trajectory_meta(cascade_id);
    INSERT INTO trajectory_meta VALUES ('unrelated');
    CREATE TABLE steps(idx PRIMARY KEY,step_format,step_type,status,step_payload)`);
  const correct = Buffer.from(head + middle + tail);
  const payload = field(20, Buffer.concat([field(8, Buffer.from('private')), field(1, correct)]));
  db.prepare('INSERT INTO steps VALUES (2,0,15,3,?)').run(payload);
  assert.equal(current().sourceIncomplete, true);
  db.exec("UPDATE trajectory_meta SET cascade_id='native'; BEGIN EXCLUSIVE");
  assert.equal(current().sourceIncomplete, true);
  db.exec('COMMIT');
  assert.deepEqual(live().map(e => [e.eventId, e.text]), [['native:agy-step-2', correct.toString()]]);
  assert.deepEqual(live(), []);
  assert.equal(current().text, correct.toString());
  assert.equal(current().sourceIncomplete, undefined);
  assert.equal(readAgyConversationHistory(path).messages[0].sourceIncomplete, true);

  const late = { ...row, step_index: 3 };
  appendFileSync(path, JSON.stringify(late) + '\n');
  assert.deepEqual(live(), []);
  adapter.pendingPlannerText.get('native:agy-step-3').since -= 2000;
  assert.deepEqual(live().map(e => [e.eventId, e.sourceIncomplete]), [['native:agy-step-3', true]]);
  const wrong = field(20, field(1, Buffer.from(tail + middle + head)));
  db.prepare('INSERT INTO steps VALUES (3,0,15,3,?)').run(wrong);
  assert.equal(current().sourceIncomplete, true);
  db.prepare('UPDATE steps SET step_payload=? WHERE idx=3').run(payload);
  const options = { historyVersion: 2, body: { messageId: 'native:agy-step-3', offset: 0 } };
  const fixed = readAgyConversationHistory(path, options).bodyChunk;
  assert.equal(Buffer.from(fixed.data, 'base64').toString(), correct.toString());
  assert.deepEqual(live(), [], 'repair via history must not replay the old event');

  const full = join(dirname(path), 'transcript_full.jsonl');
  const official = head + 'x'.repeat(Buffer.byteLength(middle)) + tail;
  writeFileSync(full, JSON.stringify({ ...late, truncated_fields: [], content: official }));
  assert.equal(current().text, official, 'a later full log supersedes a cached SQLite fallback');
  writeFileSync(full, JSON.stringify({ ...late, truncated_fields: [], content: 'wrong step content' }));
  assert.equal(current().text, correct.toString(), 'a mismatched full record falls back to SQLite');
});
