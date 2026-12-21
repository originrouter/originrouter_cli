import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, mock } from 'node:test';
import { decryptAttachmentBytes, encryptAttachmentBytes, probeImageDimensions, sha256 } from '../src/attachments/attachmentCrypto.js';
import { SessionAttachmentStore, pruneExpiredAttachments, sanitizeAttachmentName } from '../src/attachments/sessionAttachmentStore.js';
import { AttachmentRelayTransfers } from '../src/attachments/ossAttachmentTransfer.js';
import { readClaudeConversationHistory } from '../src/runtime/claudeConversationHistory.js';
import { readCodexConversationHistory } from '../src/adapters/codex/jsonlScanner.js';
import { readAgyConversationHistory } from '../src/adapters/agy/history.js';
import { generateClaudeHookSettings, cleanupClaudeHookSettings } from '../src/adapters/claude/hookSettings.js';
import { codexBridgeArgs } from '../src/adapters/codex/nativeBridge.js';
import { startLocalApi } from '../src/local/localApi.js';
import { ExternalAgentRegistry } from '../src/local/externalAgentRegistry.js';
import { ExternalAgentRelayRouter } from '../src/daemon/externalAgentRelayRouter.js';
import { ensureApiToken } from '../src/persistence/authToken.js';

const vectors = JSON.parse(readFileSync(new URL('./fixtures/agentAttachmentCryptoVectors.json', import.meta.url)));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH1sAAAAASUVORK5CYII=', 'base64');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'or-attachments-test-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

test('workspace attachment hits skip file reads, hashes and manifest writes', t => {
  const root = fixture(t);
  const store = new SessionAttachmentStore(root);
  const file = join(root, 'notes.md');
  const options = { cwd: root, conversationKey: 'conv', messageId: 'one', filePath: file };
  writeFileSync(file, 'original');
  const first = store.registerLocalFile(options);
  const read = t.mock.method(fs, 'readFileSync');
  const write = t.mock.method(fs, 'writeFileSync');
  const hash = t.mock.method(crypto, 'createHash');
  syncBuiltinESMExports();
  try {
    assert.equal(store.registerLocalFile({ ...options, messageId: 'two' }).ref.attachmentId, first.ref.attachmentId);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
    assert.equal(hash.mock.callCount(), 0);
  } finally {
    read.mock.restore();
    write.mock.restore();
    hash.mock.restore();
    syncBuiltinESMExports();
  }
  writeFileSync(file, 'changed content');
  assert.notEqual(store.registerLocalFile(options).ref.attachmentId, first.ref.attachmentId);
});

test('outline uses attachment metadata and the panel scans beyond the latest page', t => {
  const root = fixture(t);
  const store = new SessionAttachmentStore(root);
  const path = join(root, 'claude.jsonl');
  for (const name of ['older.txt', 'latest.txt']) writeFileSync(join(root, name), name);
  writeFileSync(path, ['older.txt', 'latest.txt'].map(name => JSON.stringify({
    type: 'user', uuid: name, message: { content: `Summarize @${name}` },
  })).join('\n'));
  const registry = new ExternalAgentRegistry({ attachmentStore: store });
  registry.register({ sessionId: 'run', conversationId: 'conv', agent: 'claude', cwd: root, transcriptPath: path });
  const options = { historyVersion: 2, limit: 1 };
  const { outline } = registry.history('run', { ...options, outline: {} });
  assert.deepEqual(outline.items.map(item => item.firstAttachmentName), ['older.txt', 'latest.txt']);
  assert.deepEqual(store.listAttachments('conv'), []);
  const page = registry.history('run', options);
  assert.equal(page.messages[0].attachments[0].name, 'latest.txt');
  assert.deepEqual(store.listAttachments('conv').map(item => item.ref.name), ['latest.txt']);
  registry.attachmentConversation('run', { scanTranscript: true });
  assert.deepEqual(store.listAttachments('conv').map(item => item.ref.name).sort(), ['latest.txt', 'older.txt']);
});

function decrypt(ciphertext, vector, options) {
  return decryptAttachmentBytes(ciphertext, {
    ...vector, expectedSha256: vector.sha256, expectedCipherSha256: vector.cipherSha256, ...options,
  });
}

test('raw and gzip AES-256-GCM vectors, tamper detection and bounded inflation', async () => {
  for (const vector of vectors) {
    const plain = Buffer.from(vector.plaintextHex, 'hex');
    const cipher = Buffer.from(vector.ciphertextHex, 'hex');
    assert.deepEqual(await decrypt(cipher, vector), plain);
    if (vector.encoding === 'raw') {
      const encrypted = await encryptAttachmentBytes(plain, {
        blobId: vector.blobId, key: Buffer.from(vector.keyB64, 'base64'), nonce: Buffer.from(vector.nonceB64, 'base64'),
      });
      assert.deepEqual(encrypted.cipherBuf, cipher);
    }
    await assert.rejects(decrypt(cipher, vector, { blobId: 'different' }));
    await assert.rejects(decrypt(Buffer.concat([cipher, Buffer.from([1])]), vector), /integrity/);
    if (vector.encoding === 'gzip') await assert.rejects(decrypt(cipher, vector, { maxPlainBytes: 1 }));
  }
});

test('image headers for PNG, JPEG, WebP and GIF', () => {
  const headers = [
    [png, 1, 1, 'image/png'],
    [Buffer.from('ffd8ffc0000b080004000301011100', 'hex'), 3, 4, 'image/jpeg'],
    [Buffer.from('524946461600000057454250565038580a00000000000000060000080000', 'hex'), 7, 9, 'image/webp'],
    [Buffer.from('47494638396102000500', 'hex'), 2, 5, 'image/gif'],
  ];
  for (const [buf, width, height, mime] of headers) assert.deepEqual(probeImageDimensions(buf), { width, height, mime });
  assert.equal(probeImageDimensions(Buffer.from('not an image')), null);
});

test('private path control, name sanitization, modes and active LRU protection', t => {
  const root = fixture(t);
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  const store = new SessionAttachmentStore(root);
  assert.equal(sanitizeAttachmentName('../../中文 | notes.pdf'), '中文___notes.pdf');
  writeFileSync(join(root, 'outside'), 'secret');
  if (process.platform !== 'win32') {
    symlinkSync(join(root, 'outside'), join(cwd, 'link'));
    assert.equal(store.registerLocalFile({ cwd, conversationKey: 'old', filePath: 'link' }), null);
  }
  const item = store.stageBuffer({ conversationKey: 'old', name: 'photo.png', buffer: png, source: 'tui' });
  assert.equal(item.ref.previewDataUrl.startsWith('data:image/png;'), true);
  assert.equal(store.registerLocalFile({ cwd, conversationKey: 'old', filePath: join(store.sessionDir('old'), 'manifest.json') }), null);
  if (process.platform !== 'win32') {
    assert.equal(statSync(item.localPath).mode & 0o777, 0o400);
    assert.equal(statSync(join(store.sessionDir('old'), 'manifest.json')).mode & 0o777, 0o600);
    assert.equal(statSync(store.sessionDir('old')).mode & 0o777, 0o700);
  }
  store.stageBuffer({ conversationKey: 'active', name: 'photo.png', buffer: png });
  for (const key of ['old', 'active']) utimesSync(store.sessionDir(key), new Date(1), new Date(1));
  assert.deepEqual(pruneExpiredAttachments(root, { activeConversationKeys: ['active'], maxTotalBytes: 0 }), ['old']);
  assert.equal(store.listAttachments('active').length, 1);
});

test('inactive attachment directories expire after 60 days', t => {
  const root = fixture(t);
  const store = new SessionAttachmentStore(root);
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  for (const [conversationKey, age] of [['recent', 59], ['expired', 61]]) {
    store.stageBuffer({ conversationKey, name: 'photo.png', buffer: png, source: 'tui' });
    const lastAccess = new Date(now - age * day);
    utimesSync(store.sessionDir(conversationKey), lastAccess, lastAccess);
  }
  assert.deepEqual(pruneExpiredAttachments(root, { now }), ['expired']);
  assert.equal(store.listAttachments('recent').length, 1);
});

test('authenticated Local API streams 5 MiB and rejects a cross-session fetch', async t => {
  const root = fixture(t);
  const store = new SessionAttachmentStore(root);
  const registry = new ExternalAgentRegistry({ attachmentStore: store });
  for (const sessionId of ['session_a', 'session_b']) registry.register({ sessionId, agent: 'codex', cwd: root });
  const token = ensureApiToken(root);
  const server = await startLocalApi({ stateDir: root, bindAddress: "127.0.0.1", sessionManager: {}, attachmentStore: store, externalAgentRegistry: registry },
    { bindAddress: '127.0.0.1', apiTokenPath: join(root, 'api.token'), allowLan: false });
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.port}/agent/local/sessions`;
  const bytes = Buffer.alloc(5 * 1024 * 1024, 37);
  const headers = { Authorization: `Bearer ${token}` };
  const upload = await fetch(`${origin}/session_a/attachments`, {
    method: 'POST', body: bytes, headers: {
      ...headers, 'X-Attachment-Name': 'test.bin', 'X-Attachment-Id': 'att_stream',
      'X-Attachment-Mime': 'application/octet-stream', 'X-Attachment-Sha256': sha256(bytes),
    },
  });
  assert.equal(upload.status, 200, JSON.stringify(await upload.clone().json()));
  assert.equal((await upload.json()).attachment.transport, 'local');
  const download = await fetch(`${origin}/session_a/attachments/att_stream`, { headers });
  assert.equal(download.headers.get('x-attachment-sha256'), sha256(bytes));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  assert.equal((await fetch(`${origin}/session_b/attachments/att_stream`, { headers })).status, 404);
  const authorization = await fetch(`${origin}/session_a/attachments/authorize`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'GET', attachmentId: 'att_stream' }),
  });
  assert.equal(authorization.status, 200);
  const scoped = { Authorization: `Attachment ${(await authorization.json()).token}` };
  assert.equal((await fetch(`${origin}/session_b/attachments/att_stream`, { headers: scoped })).status, 401);
  const allowed = await fetch(`${origin}/session_a/attachments/att_stream`, { headers: scoped });
  assert.equal(allowed.status, 200);
  await allowed.body.cancel();
  assert.equal((await fetch(`${origin}/session_a/attachments/att_stream`, { headers: scoped })).status, 401);
});

test('shared SHA-256 relay fetch encrypts once and confines keys to E2EE replies', async t => {
  const root = fixture(t);
  const store = new SessionAttachmentStore(root);
  for (const attachmentId of ['att_first', 'att_second']) {
    store.stageBuffer({ conversationKey: 'conv', buffer: png, name: 'test.png', attachmentId, source: 'tui' });
  }
  let uploads = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    uploads++;
    assert.equal(url.hostname, 'oss.example');
    assert.equal([...options.body.keys()].at(-1), 'file');
    assert.equal(options.body.get('x-oss-object-acl'), 'private');
    assert.equal(options.body.get('file').size, png.length + 16);
    return new Response('', { status: 200 });
  });
  const transfers = new AttachmentRelayTransfers(store, async (kind, { cipher_size }) => {
    assert.equal(kind, 'upload');
    return { blob_id: vectors[0].blobId, upload_url: 'https://oss.example', method: 'POST',
      fields: { key: 'private-object.enc', 'x-oss-object-acl': 'private' }, max_bytes: cipher_size,
      object_expires_at: '2099-12-31T00:00:00Z' };
  });
  const registry = new ExternalAgentRegistry({ attachmentStore: store });
  registry.register({ sessionId: 'run', conversationId: 'conv', agent: 'codex', cwd: root });
  const send = mock.fn(async () => {});
  const router = new ExternalAgentRelayRouter({ registry, relayClient: { send }, attachmentTransfers: transfers });
  const control = { sessionId: 'run', __originrouterSourceDeviceId: 'app', __originrouterE2eeSessionId: 'sealed' };
  await router.handle({ type: 'agent.attachments.list', requestId: 'plaintext', sessionId: 'run' });
  assert.equal(send.mock.callCount(), 0);
  await Promise.all(['att_first', 'att_second'].map(attachmentId => router.handle({
    ...control, type: 'agent.attachment.fetch', requestId: attachmentId, attachmentId,
  })));
  assert.equal(uploads, 1);
  assert.deepEqual(send.mock.calls.map(call => call.arguments[2]), [{ replySessionId: 'sealed' }, { replySessionId: 'sealed' }]);
  await router.handle({ ...control, type: 'agent.attachments.list', requestId: 'list' });
  const result = send.mock.calls.at(-1).arguments[1];
  assert.equal(result.attachments.length, 2);
  assert.equal(result.attachments[0].oss.blobId, result.attachments[1].oss.blobId);
});

test('Claude only grants Read on the session attachment directory and Codex keeps its bridge', t => {
  const root = fixture(t);
  const path = generateClaudeHookSettings({
    port: 1234, attachmentDir: join(root, 'attachments', 'conv'),
    settingsOverride: { permissions: { allow: ['Read(./notes/**)'], deny: ['Write(*)'] } },
  });
  t.after(() => cleanupClaudeHookSettings(path));
  const settings = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(settings.permissions.allow[0], 'Read(./notes/**)');
  assert.match(settings.permissions.allow[1], /^Read\(\/\/.*\/attachments\/conv\/\*\*\)$/);
  assert.equal(settings.permissions.deny[0], 'Write(*)');
  const args = codexBridgeArgs([], root);
  assert.ok(args && !JSON.stringify(args).includes('--add-dir'));
});

test('reverse readers stage Claude base64, Codex missing-path fallback and AGY uploads', t => {
  const root = fixture(t);
  const store = new SessionAttachmentStore(root);
  const context = (conversationKey) => ({ store, conversationKey, cwd: root });
  const claude = join(root, 'claude.jsonl');
  writeFileSync(claude, JSON.stringify({ type: 'user', uuid: 'claude-message', message: {
    content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } }],
  } }));
  assert.equal(readClaudeConversationHistory(claude, { attachmentContext: context('claude') }).messages[0].attachments[0].sha256, sha256(png));
  const codex = join(root, 'codex.jsonl');
  writeFileSync(codex, [
    { type: 'event_msg', payload: { type: 'user_message', turn_id: 'turn', local_images: ['/tmp/nonexistent-image.png'], message: '' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', turn_id: 'turn', content: [{ type: 'input_image', image_url: `data:image/png;base64,${png.toString('base64')}` }] } },
  ].map(row => JSON.stringify(row)).join('\n'));
  assert.equal(readCodexConversationHistory(codex, { attachmentContext: context('codex') }).messages[0].attachments[0].sha256, sha256(png));
  const logs = join(root, 'agy', '.system_generated', 'logs');
  const uploads = join(root, 'agy', '.user_uploaded');
  mkdirSync(logs, { recursive: true });
  mkdirSync(uploads);
  writeFileSync(join(uploads, 'foo.png'), png);
  const agy = join(logs, 'transcript.jsonl');
  writeFileSync(agy, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>See foo.png</USER_REQUEST>' }));
  for (let index = 0; index < 2; index++) {
    assert.equal(readAgyConversationHistory(agy, { attachmentContext: context('agy') }).messages[0].attachments[0].sha256, sha256(png));
  }
  assert.equal(store.listAttachments('agy').length, 1);
});
