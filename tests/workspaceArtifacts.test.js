import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SessionAttachmentStore,
  isSessionAttachment,
  resolveWorkspaceFileMime,
} from '../src/attachments/sessionAttachmentStore.js';
import {
  LocalAttachmentGrants,
  handleLocalAttachmentRoute,
} from '../src/local/localAttachmentRoutes.js';
import { ExternalAgentRelayRouter } from '../src/daemon/externalAgentRelayRouter.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

test('SessionAttachmentStore.stageWorkspaceFile stages visual/doc deliverables, refreshes on edit, and stays out of user chat attachments', async () => {
  const root = mkdtempSync(join(tmpdir(), 'or-ws-art-'));
  const stateDir = join(root, 'state');
  const cwd = join(root, 'repo');
  mkdirSync(join(cwd, 'docs'), { recursive: true });
  mkdirSync(join(cwd, 'charts'), { recursive: true });
  try {
    const store = new SessionAttachmentStore(stateDir);
    const svgPath = join(cwd, 'charts', 'arch.svg');
    const fakeSvgPath = join(cwd, 'charts', 'fake.svg');
    const pngPath = join(cwd, 'charts', 'plot.png');
    const mdPath = join(cwd, 'docs', 'report.md');

    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><rect width="100" height="40" fill="#111"/></svg>');
    writeFileSync(fakeSvgPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
    writeFileSync(pngPath, TINY_PNG);
    writeFileSync(mdPath, '# Architecture Report\n\nVersion 1\n');

    const svgStaged = store.stageWorkspaceFile({ conversationKey: 'conv-1', filePath: 'charts/arch.svg', cwd });
    assert.equal(svgStaged.relativePath, 'charts/arch.svg');
    assert.equal(svgStaged.item.ref.mime, 'image/svg+xml');
    assert.equal(svgStaged.item.ref.kind, 'image');
    assert.equal(svgStaged.item.ref.source, 'artifact');
    assert.ok(svgStaged.item.ref.attachmentId.startsWith('att_ws_'));

    // Spoofed binary masquerading as .svg must NOT get image/svg+xml MIME
    const fakeSvg = store.stageWorkspaceFile({ conversationKey: 'conv-1', filePath: 'charts/fake.svg', cwd });
    assert.equal(fakeSvg.item.ref.mime, 'application/octet-stream');
    assert.equal(fakeSvg.item.ref.kind, 'file');

    // Raster PNG probes real dimensions
    const pngStaged = store.stageWorkspaceFile({ conversationKey: 'conv-1', filePath: 'charts/plot.png', cwd });
    assert.equal(pngStaged.item.ref.mime, 'image/png');
    assert.equal(pngStaged.item.ref.width, 1);
    assert.equal(pngStaged.item.ref.height, 1);

    // Markdown file staged, then edited -> must produce new sha256 + new attachmentId!
    const mdV1 = store.stageWorkspaceFile({ conversationKey: 'conv-1', filePath: mdPath, cwd });
    assert.equal(mdV1.item.ref.mime, 'text/markdown');
    assert.equal(mdV1.relativePath, 'docs/report.md');

    await new Promise((r) => setTimeout(r, 15));
    writeFileSync(mdPath, '# Architecture Report\n\nVersion 2 with updated metrics!\n');
    const mdV2 = store.stageWorkspaceFile({ conversationKey: 'conv-1', filePath: 'docs/report.md', cwd });
    assert.notEqual(mdV2.item.ref.sha256, mdV1.item.ref.sha256);
    assert.notEqual(mdV2.item.ref.attachmentId, mdV1.item.ref.attachmentId);

    // Artifacts MUST NOT pollute user-sent session attachments list
    const userAttachments = store.listAttachments('conv-1').filter(isSessionAttachment);
    assert.equal(userAttachments.length, 0);
    assert.equal(resolveWorkspaceFileMime('data.csv'), 'text/csv');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SessionAttachmentStore.stageWorkspaceFile strictly blocks traversal, symlink escapes, secrets, and directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'or-ws-sec-'));
  const stateDir = join(root, 'state');
  const cwd = join(root, 'repo');
  const outside = join(root, 'outside');
  mkdirSync(join(cwd, '.git'), { recursive: true });
  mkdirSync(join(cwd, '.ssh'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  try {
    writeFileSync(join(outside, 'secret.txt'), 'TOP_SECRET');
    writeFileSync(join(cwd, '.env'), 'API_KEY=secret');
    writeFileSync(join(cwd, '.env.production'), 'DB_PASS=secret');
    writeFileSync(join(cwd, 'private.pem'), '-----BEGIN PRIVATE KEY-----');
    writeFileSync(join(cwd, 'tls.key'), 'KEYDATA');
    writeFileSync(join(cwd, '.git', 'config'), '[core]');
    writeFileSync(join(cwd, '.ssh', 'id_rsa'), 'RSA');
    symlinkSync(join(outside, 'secret.txt'), join(cwd, 'escaped.md'));

    const store = new SessionAttachmentStore(stateDir);
    const blocked = [
      '../outside/secret.txt',
      join(outside, 'secret.txt'),
      'escaped.md',
      '.env',
      '.env.production',
      'private.pem',
      'tls.key',
      '.git/config',
      '.ssh/id_rsa',
      '.',
      'does-not-exist.md',
    ];
    for (const badPath of blocked) {
      assert.throws(
        () => store.stageWorkspaceFile({ conversationKey: 'conv-sec', filePath: badPath, cwd }),
        (err) => err.code === 'workspace_file_unavailable',
        `Expected ${badPath} to be blocked`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Local HTTP workspace-file route stages and streams live workspace files and rejects collaboration sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'or-ws-http-'));
  const stateDir = join(root, 'state');
  const cwd = join(root, 'repo');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'summary.md'), '# Live Report\nHello remote!');
  const store = new SessionAttachmentStore(stateDir);
  const grants = new LocalAttachmentGrants();

  const ctx = {
    attachmentStore: store,
    attachmentGrants: grants,
    externalAgentRegistry: {
      isCollaborationSession: (id) => id === 'ags_collab',
      attachmentConversation: (id) => {
        if (id !== 'ags_live') throw Object.assign(new Error('not found'), { code: 'SESSION_NOT_FOUND' });
        return 'conv-http';
      },
      workspaceFileContext: (id) => {
        if (id !== 'ags_live') throw Object.assign(new Error('not found'), { code: 'SESSION_NOT_FOUND' });
        return { conversationId: 'conv-http', cwd };
      },
    },
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const handled = await handleLocalAttachmentRoute(ctx, req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    // Collaboration session rejected 409
    const collabRes = await fetch(`${base}/agent/local/sessions/ags_collab/workspace-file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'summary.md' }),
    });
    assert.equal(collabRes.status, 409);

    // Stage valid file
    const stageRes = await fetch(`${base}/agent/local/sessions/ags_live/workspace-file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'summary.md' }),
    });
    assert.equal(stageRes.status, 200);
    const staged = await stageRes.json();
    assert.equal(staged.ok, true);
    assert.equal(staged.relativePath, 'summary.md');
    assert.equal(staged.attachment.mime, 'text/markdown');
    assert.equal(staged.attachment.transport, 'local');

    // Download via existing attachment endpoint
    const dlRes = await fetch(`${base}/agent/local/sessions/ags_live/attachments/${staged.attachment.attachmentId}`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('x-attachment-sha256'), staged.attachment.sha256);
    assert.equal(dlRes.headers.get('content-security-policy'), 'sandbox');
    assert.equal(await dlRes.text(), '# Live Report\nHello remote!');
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ExternalAgentRelayRouter handles agent.workspace_file.fetch over E2EE relay', async () => {
  const replies = [];
  const router = new ExternalAgentRelayRouter({
    relayClient: {
      send: async (type, payload) => {
        replies.push({ type, payload });
      },
    },
    registry: {
      has: () => true,
      workspaceFileContext: (sid) => {
        if (sid === 'ags_missing') throw Object.assign(new Error('missing'), { code: 'SESSION_NOT_FOUND' });
        return { conversationId: 'conv-relay', cwd: '/tmp/ws' };
      },
    },
    isCollaborationSession: (sid) => sid === 'ags_collab',
    attachmentTransfers: {
      async fetchWorkspaceFile(convId, cwd, filePath, sid) {
        assert.equal(convId, 'conv-relay');
        assert.equal(cwd, '/tmp/ws');
        assert.equal(sid, 'ags_ok');
        if (filePath === '.env') throw Object.assign(new Error('blocked'), { code: 'workspace_file_unavailable' });
        return {
          attachment: { version: 1, attachmentId: 'att_ws_abc', name: 'arch.svg', mime: 'image/svg+xml', size: 42, sha256: 'a'.repeat(64) },
          relativePath: 'charts/arch.svg',
          mtimeMs: 1700000000000,
        };
      },
    },
  });

  const envelope = { __originrouterE2eeSessionId: 'e2ee-1', __originrouterSourceDeviceId: 'dev-phone' };

  await router.handle({ ...envelope, type: 'agent.workspace_file.fetch', sessionId: 'ags_ok', requestId: 'r1', path: 'charts/arch.svg' });
  assert.equal(replies.at(-1).type, 'agent.workspace_file.fetch.result');
  assert.equal(replies.at(-1).payload.ok, true);
  assert.equal(replies.at(-1).payload.relativePath, 'charts/arch.svg');
  assert.equal(replies.at(-1).payload.attachment.mime, 'image/svg+xml');

  await router.handle({ ...envelope, type: 'agent.workspace_file.fetch', sessionId: 'ags_ok', requestId: 'r2', path: '.env' });
  assert.equal(replies.at(-1).payload.ok, false);
  assert.equal(replies.at(-1).payload.error, 'workspace_file_unavailable');

  await router.handle({ ...envelope, type: 'agent.workspace_file.fetch', sessionId: 'ags_collab', requestId: 'r3', path: 'a.md' });
  assert.equal(replies.at(-1).payload.ok, false);
  assert.equal(replies.at(-1).payload.error, 'workspace_file_unavailable');

  await router.handle({ ...envelope, type: 'agent.workspace_file.fetch', sessionId: 'ags_missing', requestId: 'r4', path: 'a.md' });
  assert.equal(replies.at(-1).payload.ok, false);
  assert.equal(replies.at(-1).payload.error, 'session_not_registered');
});

test('stageWorkspaceFile re-hashes same-size rapid edits, recovers missing blobs, prunes old revisions, and blocks extended secrets', () => {
  const root = mkdtempSync(join(tmpdir(), 'or-ws-polish-'));
  const stateDir = join(root, 'state');
  const cwd = join(root, 'repo');
  mkdirSync(cwd, { recursive: true });
  try {
    const store = new SessionAttachmentStore(stateDir);
    const svgPath = join(cwd, 'diagram.svg');

    // Rapid same-length edits (same byte count, no sleep) must NEVER serve stale hash
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#111111"/></svg>');
    const r1 = store.stageWorkspaceFile({ conversationKey: 'conv-p', filePath: 'diagram.svg', cwd });
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#222222"/></svg>');
    const r2 = store.stageWorkspaceFile({ conversationKey: 'conv-p', filePath: 'diagram.svg', cwd });
    assert.notEqual(r2.item.ref.sha256, r1.item.ref.sha256);

    // Deleting staged blob from disk must recover cleanly on next stage
    rmSync(r2.item.localPath, { force: true });
    const r2Recovered = store.stageWorkspaceFile({ conversationKey: 'conv-p', filePath: 'diagram.svg', cwd });
    assert.equal(r2Recovered.item.ref.sha256, r2.item.ref.sha256);
    assert.ok(store.getAttachment('conv-p', r2Recovered.item.ref.attachmentId));

    // Additional edits prune superseded revisions to max 2 retained per file
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#333333"/></svg>');
    store.stageWorkspaceFile({ conversationKey: 'conv-p', filePath: 'diagram.svg', cwd });
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#444444"/></svg>');
    store.stageWorkspaceFile({ conversationKey: 'conv-p', filePath: 'diagram.svg', cwd });
    const retained = store.listAttachments('conv-p').filter((e) => e.ref.source === 'artifact');
    assert.ok(retained.length <= 2, `Expected <= 2 retained revisions, got ${retained.length}`);

    // Extended secret files blocked
    for (const secretName of ['.envrc', 'prod.env', '.git-credentials', '.pgpass', 'client.ppk']) {
      writeFileSync(join(cwd, secretName), 'TOP_SECRET');
      assert.throws(
        () => store.stageWorkspaceFile({ conversationKey: 'conv-p', filePath: secretName, cwd }),
        (err) => err.code === 'workspace_file_unavailable',
        `Expected ${secretName} to be blocked`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
