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
import { resolveAgentArtifactRoots } from '../src/local/externalAgentRegistry.js';
import { mapCodexJsonLine } from '../src/adapters/codex/jsonlScanner.js';
import { mapCodexAppServerEvent } from '../src/adapters/codex/eventMapper.js';
import { decryptAttachmentBytes, encryptAttachmentBytes } from '../src/attachments/attachmentCrypto.js';
import { PROTECTED_DEVICE_MESSAGE_TYPES } from '../src/security/deviceE2eeRelayTransport.js';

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

    // metadataOnly returns size/mime without staging any blob on disk
    const metaRes = await fetch(`${base}/agent/local/sessions/ags_live/workspace-file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'summary.md', metadataOnly: true }),
    });
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.ok, true);
    assert.equal(meta.metadataOnly, true);
    assert.equal(meta.relativePath, 'summary.md');
    assert.equal(meta.mime, 'text/markdown');
    assert.equal(meta.size, Buffer.byteLength('# Live Report\nHello remote!'));
    assert.equal(store.listAttachments('conv-http').length, 0);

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
  assert.equal(PROTECTED_DEVICE_MESSAGE_TYPES.has('agent.workspace_file.fetch'), true);
  assert.equal(PROTECTED_DEVICE_MESSAGE_TYPES.has('agent.workspace_file.fetch.result'), true);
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

test('Multi-agent scoped artifact roots allow AGY brain / Claude plans / Codex generated_images while strictly isolating logs, other sessions, and secrets', () => {
  const root = mkdtempSync(join(tmpdir(), 'or-ws-multi-'));
  const home = join(root, 'home');
  const stateDir = join(root, 'state');
  const cwd = join(root, 'repo');
  const myBrain = join(home, '.gemini', 'antigravity-cli', 'brain', '3b21a025-f2ed-401e-aa6f-ec625236e415');
  const otherBrain = join(home, '.gemini', 'antigravity-cli', 'brain', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  const claudePlans = join(home, '.claude', 'plans');
  const codexImages = join(home, '.codex', 'generated_images');
  mkdirSync(join(cwd), { recursive: true });
  mkdirSync(join(myBrain, '.system_generated', 'logs'), { recursive: true });
  mkdirSync(join(myBrain, '.user_uploaded'), { recursive: true });
  mkdirSync(join(myBrain, 'scratch'), { recursive: true });
  mkdirSync(otherBrain, { recursive: true });
  mkdirSync(claudePlans, { recursive: true });
  mkdirSync(codexImages, { recursive: true });
  try {
    const store = new SessionAttachmentStore(stateDir);
    const planMd = join(myBrain, 'implementation_plan.md');
    const scratchSvg = join(myBrain, 'scratch', 'flow.svg');
    const transcriptLog = join(myBrain, '.system_generated', 'logs', 'transcript.jsonl');
    const userUpload = join(myBrain, '.user_uploaded', 'pic.png');
    const otherPlan = join(otherBrain, 'secret_plan.md');
    const geminiCreds = join(home, '.gemini', 'oauth_creds.json');
    const escapeLink = join(myBrain, 'escape.md');
    writeFileSync(planMd, '# AGY Implementation Plan\n');
    writeFileSync(scratchSvg, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
    writeFileSync(transcriptLog, '{"secret":true}\n');
    writeFileSync(userUpload, TINY_PNG);
    writeFileSync(otherPlan, '# Other session plan');
    writeFileSync(geminiCreds, '{"token":"secret"}');
    symlinkSync(geminiCreds, escapeLink);

    const agyRoots = resolveAgentArtifactRoots({
      agent: 'agy',
      nativeSessionId: '3b21a025-f2ed-401e-aa6f-ec625236e415',
      transcriptPath: transcriptLog,
    }, { home });
    const stagedPlan = store.stageWorkspaceFile({
      conversationKey: 'conv-agy', filePath: planMd, cwd, trustedArtifactDirs: agyRoots,
    });
    assert.equal(stagedPlan.relativePath, 'artifacts/implementation_plan.md');
    assert.equal(stagedPlan.item.ref.mime, 'text/markdown');

    const stagedSvg = store.stageWorkspaceFile({
      conversationKey: 'conv-agy', filePath: scratchSvg, cwd, trustedArtifactDirs: agyRoots,
    });
    assert.equal(stagedSvg.relativePath, 'artifacts/scratch/flow.svg');
    assert.equal(stagedSvg.item.ref.mime, 'image/svg+xml');

    // Internal logs, user_uploaded, other sessions, root .gemini creds, and symlinks MUST fail
    for (const denied of [transcriptLog, userUpload, otherPlan, geminiCreds, escapeLink]) {
      assert.throws(
        () => store.stageWorkspaceFile({ conversationKey: 'conv-agy', filePath: denied, cwd, trustedArtifactDirs: agyRoots }),
        (err) => err.code === 'workspace_file_unavailable',
        `AGY must block ${denied}`,
      );
    }

    // Claude plans: only .md/.markdown inside ~/.claude/plans; ~/.claude/settings.json & non-md blocked
    const claudePlan = join(claudePlans, 'purrfect-plan.md');
    const claudeBadExt = join(claudePlans, 'script.sh');
    const claudeSettings = join(home, '.claude', 'settings.json');
    writeFileSync(claudePlan, '# Claude Plan\n');
    writeFileSync(claudeBadExt, '#!/bin/sh\necho hi');
    writeFileSync(claudeSettings, '{"apiKey":"secret"}');
    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      const claudeRoots = resolveAgentArtifactRoots({ agent: 'claude' }, { home });
      const stagedClaudePlan = store.stageWorkspaceFile({
        conversationKey: 'conv-claude', filePath: claudePlan, cwd, trustedArtifactDirs: claudeRoots,
      });
      assert.equal(stagedClaudePlan.relativePath, 'plans/purrfect-plan.md');
      for (const denied of [claudeBadExt, claudeSettings]) {
        assert.throws(
          () => store.stageWorkspaceFile({ conversationKey: 'conv-claude', filePath: denied, cwd, trustedArtifactDirs: claudeRoots }),
          (err) => err.code === 'workspace_file_unavailable',
          `Claude must block ${denied}`,
        );
      }
    } finally {
      if (prevClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    }

    // Codex generated_images: only images inside ~/.codex/generated_images; ~/.codex/auth.json blocked
    const codexImg = join(codexImages, 'render.png');
    const codexAuth = join(home, '.codex', 'auth.json');
    writeFileSync(codexImg, TINY_PNG);
    writeFileSync(codexAuth, '{"access_token":"secret"}');
    const prevCodexHome = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    try {
      const codexRoots = resolveAgentArtifactRoots({ agent: 'codex' }, { home });
      const stagedCodexImg = store.stageWorkspaceFile({
        conversationKey: 'conv-codex', filePath: codexImg, cwd, trustedArtifactDirs: codexRoots,
      });
      assert.equal(stagedCodexImg.relativePath, 'generated_images/render.png');
      assert.equal(stagedCodexImg.item.ref.mime, 'image/png');
      assert.throws(
        () => store.stageWorkspaceFile({ conversationKey: 'conv-codex', filePath: codexAuth, cwd, trustedArtifactDirs: codexRoots }),
        (err) => err.code === 'workspace_file_unavailable',
      );
    } finally {
      if (prevCodexHome !== undefined) process.env.CODEX_HOME = prevCodexHome;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex rollout FileChange (Map & large diff) and live patch_apply_end preserve structured file paths', () => {
  const hugeDiff = `+${'x'.repeat(25000)}`;
  const rolloutLine = JSON.stringify({
    timestamp: '2026-12-26T10:00:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      turn_id: 'turn-1',
      item: {
        type: 'FileChange',
        id: 'exec-fc-1',
        status: 'completed',
        changes: {
          '/repo/docs/report.md': { type: 'add', unified_diff: hugeDiff, move_path: null },
          '/repo/src/old.dart': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b', move_path: '/repo/src/new.dart' },
        },
      },
    },
  });
  const events = mapCodexJsonLine(rolloutLine, 7);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'agent.tool_call.end');
  assert.equal(events[0].tool, 'apply_patch');
  assert.equal(events[0].callId, 'exec-fc-1');
  assert.ok(Array.isArray(events[0].input.changes), 'Huge diff must not collapse input.changes');
  assert.equal(events[0].input.changes.length, 2);
  assert.equal(events[0].input.changes[0].path, '/repo/docs/report.md');
  assert.equal(events[0].input.changes[1].move_path, '/repo/src/new.dart');

  const liveEnd = mapCodexAppServerEvent({
    type: 'patch_apply_end',
    call_id: 'fc-live-1',
    status: 'completed',
    success: true,
    changes: [{ path: '/repo/charts/flow.svg', kind: { type: 'add' }, diff: '<svg/>' }],
  });
  assert.equal(liveEnd.length, 1);
  assert.equal(liveEnd[0].tool, 'patch');
  assert.equal(liveEnd[0].input.changes[0].path, '/repo/charts/flow.svg');
});

test('0-byte markdown file stages and survives gzip + AES-256-GCM E2EE round-trip', async () => {
  const root = mkdtempSync(join(tmpdir(), 'or-ws-zero-'));
  const stateDir = join(root, 'state');
  const cwd = join(root, 'repo');
  mkdirSync(cwd, { recursive: true });
  try {
    writeFileSync(join(cwd, 'empty.md'), '');
    const store = new SessionAttachmentStore(stateDir);
    const staged = store.stageWorkspaceFile({ conversationKey: 'conv-zero', filePath: 'empty.md', cwd });
    assert.equal(staged.item.ref.size, 0);
    assert.equal(staged.item.ref.mime, 'text/markdown');
    const enc = await encryptAttachmentBytes(Buffer.alloc(0), { blobId: 'b_0123456789abcdef0123456789abcdef', compress: true });
    assert.ok(enc.cipherSize >= 16);
    const dec = await decryptAttachmentBytes(enc.cipherBuf, {
      blobId: 'b_0123456789abcdef0123456789abcdef',
      keyB64: enc.keyB64,
      nonceB64: enc.nonceB64,
      encoding: enc.encoding,
      expectedSha256: enc.sha256,
      expectedCipherSha256: enc.cipherSha256,
      maxPlainBytes: 1,
    });
    assert.equal(dec.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
