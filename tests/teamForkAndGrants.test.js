import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { computeRepoFingerprint, normalizeGitRemoteUrl } from '../src/team/repoFingerprint.js';
import { loadWorkspaceEnvSecrets, redactSecretsInText } from '../src/team/secretRedactor.js';
import {
  exportSessionFork,
  importSessionFork,
  materializePortablePaths,
  sanitizePathsToPortable,
} from '../src/team/sessionFork.js';
import {
  EphemeralGrantBroker,
  signSessionGrant,
  verifySessionGrant,
} from '../src/team/ephemeralGrantBroker.js';

function rawPubB64Url(publicKey) {
  return publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
}

function initGitRepo(dir, remoteUrl = '') {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  if (remoteUrl) {
    execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir, stdio: 'ignore' });
  }
}

test('repoFingerprint normalizes URLs identically and falls back to root commit', () => {
  assert.equal(
    normalizeGitRemoteUrl('https://alice:ghp_secret@GitHub.com/Org/Repo.git'),
    'github.com/org/repo'
  );
  assert.equal(
    normalizeGitRemoteUrl('git@github.com:org/repo.git'),
    'github.com/org/repo'
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'or-rfp-'));
  try {
    const repoA = path.join(tmp, 'a');
    const repoB = path.join(tmp, 'b');
    const repoLocal = path.join(tmp, 'local');
    initGitRepo(repoA, 'https://token123@github.com/Acme/App.git');
    initGitRepo(repoB, 'git@github.com:acme/app.git');
    initGitRepo(repoLocal);

    const fpA = computeRepoFingerprint(repoA);
    const fpB = computeRepoFingerprint(repoB);
    const fpLocal = computeRepoFingerprint(repoLocal);
    assert.match(fpA.repoFingerprint, /^repo_[0-9a-f]{24}$/);
    assert.equal(fpA.repoFingerprint, fpB.repoFingerprint);
    assert.equal(fpLocal.source, 'root_commit');
    assert.match(fpLocal.repoFingerprint, /^repo_[0-9a-f]{24}$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('secretRedactor scrubs cloud keys, DSNs, PEMs, and workspace .env literals', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'or-redact-'));
  try {
    fs.writeFileSync(
      path.join(tmp, '.env.local'),
      'CUSTOM_INTERNAL_SECRET="super_secret_prod_val_998877"\nNODE_ENV=development\n'
    );
    const envSecrets = loadWorkspaceEnvSecrets(tmp);
    assert.ok(envSecrets.includes('super_secret_prod_val_998877'));

    const sample = [
      'key1=LTAI5tAbCdEfGhIjKlMn',
      'key2=AIzaSyD-1234567890abcdef12345',
      'key3=xoxb-1234567890-abcdef',
      'key4=sk_live_1234567890abcdef1234',
      'dsn=mysql://root:mySecretPass@db.internal:3306/upt',
      'custom=super_secret_prod_val_998877',
    ].join('\n');

    const res = redactSecretsInText(sample, envSecrets);
    assert.ok(res.redactedCount >= 6);
    assert.ok(!res.text.includes('LTAI5t'));
    assert.ok(!res.text.includes('AIzaSy'));
    assert.ok(!res.text.includes('xoxb-'));
    assert.ok(!res.text.includes('sk_live_'));
    assert.ok(!res.text.includes('mySecretPass'));
    assert.ok(!res.text.includes('super_secret_prod_val_998877'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sessionFork multi-device Envelope E2EE export, import, worktree patch & negative checks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'or-fork-'));
  try {
    const aliceRepo = path.join(tmp, 'alice-repo');
    const bobRepo = path.join(tmp, 'bob-repo');
    initGitRepo(aliceRepo, 'git@github.com:acme/squad.git');
    initGitRepo(bobRepo, 'https://github.com/acme/squad.git');

    // Add a workspace .env secret and an uncommitted edit on Alice's repo
    fs.writeFileSync(path.join(aliceRepo, '.env'), 'STRIPE_WEBHOOK_SECRET=whsec_9876543210abcdef\n');
    fs.writeFileSync(path.join(aliceRepo, 'README.md'), 'hello\nalice uncommitted fix\n');
    const attPath = path.join(tmp, 'screenshot.txt');
    fs.writeFileSync(attPath, 'fake-image-bytes');

    const aliceSessionPath = path.join(tmp, 'alice-session.jsonl');
    const rec1 = {
      type: 'user',
      sessionId: 'orig-sess-1',
      uuid: 'u-1',
      cwd: fs.realpathSync(aliceRepo),
      message: {
        role: 'user',
        content: `Check ${fs.realpathSync(aliceRepo)}/README.md with whsec_9876543210abcdef and [OriginRouter Attachment: ${attPath}]`,
      },
    };
    const rec2 = {
      type: 'assistant',
      sessionId: 'orig-sess-1',
      uuid: 'u-2',
      parentUuid: 'u-1',
      cwd: fs.realpathSync(aliceRepo),
      costUSD: 0.42,
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'private internal thoughts' },
          { type: 'text', text: 'Updated README.md with LTAI5tAbCdEfGhIjKlMn' },
        ],
      },
    };
    fs.writeFileSync(aliceSessionPath, `${JSON.stringify(rec1)}\n${JSON.stringify(rec2)}\n`);

    const aliceSign = crypto.generateKeyPairSync('ed25519');
    const bobWorkDh = crypto.generateKeyPairSync('x25519');
    const bobHomeDh = crypto.generateKeyPairSync('x25519');
    const malloryDh = crypto.generateKeyPairSync('x25519');

    // Reject agy binary DB engine
    assert.throws(
      () =>
        exportSessionFork({
          engine: 'agy',
          sessionFilePath: aliceSessionPath,
          workspaceDir: aliceRepo,
          recipientDevices: [],
        }),
      (err) => err.code === 'unsupported_engine_binary_db'
    );

    const exported = exportSessionFork({
      engine: 'claude',
      sessionFilePath: aliceSessionPath,
      workspaceDir: aliceRepo,
      title: 'Debug race condition',
      attachmentsMode: 'bundle',
      allowedAttachmentRoots: [tmp],
      includeDirtyPatch: true,
      senderDeviceId: 'dev-alice',
      senderKeyId: 'k-alice',
      senderSignPrivateKey: aliceSign.privateKey,
      recipientDevices: [
        { userId: 102, deviceId: 'bob-work', keyId: 'k-bw', dhPublicKey: rawPubB64Url(bobWorkDh.publicKey) },
        { userId: 102, deviceId: 'bob-home', keyId: 'k-bh', dhPublicKey: rawPubB64Url(bobHomeDh.publicKey) },
      ],
    });

    assert.equal(exported.meta.wrapped_keys.length, 2);
    assert.equal(exported.meta.has_dirty_patch, true);
    assert.equal(exported.meta.attachments_mode, 'bundled');
    assert.ok(exported.meta.redacted_secret_count >= 2);

    // Negative: Mallory cannot decrypt (not in wrapped_keys)
    assert.throws(
      () =>
        importSessionFork({
          encryptedBundle: exported.encryptedBundle,
          meta: exported.meta,
          localUserId: 999,
          localDeviceId: 'mallory-laptop',
          localKeyId: 'k-m',
          localX25519PrivateKey: malloryDh.privateKey,
          senderSignPublicKey: rawPubB64Url(aliceSign.publicKey),
          targetWorkspaceDir: bobRepo,
        }),
      (err) => err.code === 'fork_device_key_not_wrapped'
    );

    // Negative: Tampered bundle fails Ed25519 signature verification
    const tampered = Buffer.from(exported.encryptedBundle);
    tampered[0] ^= 0xff;
    assert.throws(
      () =>
        importSessionFork({
          encryptedBundle: tampered,
          meta: exported.meta,
          localUserId: 102,
          localDeviceId: 'bob-work',
          localKeyId: 'k-bw',
          localX25519PrivateKey: bobWorkDh.privateKey,
          senderSignPublicKey: rawPubB64Url(aliceSign.publicKey),
          targetWorkspaceDir: bobRepo,
        }),
      (err) => err.code === 'fork_signature_invalid'
    );

    // Positive: Bob's Home Laptop decrypts & imports into isolated worktree!
    const claudeProjects = path.join(tmp, 'bob-claude-projects');
    const bobAttach = path.join(tmp, 'bob-attach');
    const imported = importSessionFork({
      encryptedBundle: exported.encryptedBundle,
      meta: exported.meta,
      localUserId: 102,
      localDeviceId: 'bob-home',
      localKeyId: 'k-bh',
      localX25519PrivateKey: bobHomeDh.privateKey,
      senderSignPublicKey: rawPubB64Url(aliceSign.publicKey),
      targetWorkspaceDir: bobRepo,
      applyDirtyPatchInWorktree: true,
      claudeProjectsRoot: claudeProjects,
      attachmentsBaseDir: bobAttach,
    });

    assert.equal(imported.repoMismatch, false);
    assert.ok(imported.worktreePath);
    assert.equal(imported.importedAttachmentCount, 1);
    // Worktree got Alice's patch, while Bob's main repo remained untouched!
    assert.ok(fs.readFileSync(path.join(imported.worktreePath, 'README.md'), 'utf8').includes('alice uncommitted fix'));
    assert.equal(fs.readFileSync(path.join(bobRepo, 'README.md'), 'utf8'), 'hello\n');

    // Imported JSONL has new sessionId, no secrets, no thinking/costUSD, no alice-repo path
    const rawOut = fs.readFileSync(imported.sessionFilePath, 'utf8');
    assert.ok(!rawOut.includes('whsec_9876543210abcdef'));
    assert.ok(!rawOut.includes('LTAI5tAbCdEfGhIjKlMn'));
    assert.ok(!rawOut.includes('private internal thoughts'));
    assert.ok(!rawOut.includes('costUSD'));
    assert.ok(!rawOut.includes('alice-repo'));
    assert.ok(rawOut.includes(imported.sessionId));

    // Clean up git worktree
    execFileSync('git', ['worktree', 'remove', '--force', imported.worktreePath], {
      cwd: bobRepo,
      stdio: 'ignore',
    });

    // Cross-OS path rewriting check (Windows -> POSIX / local)
    const portableWin = sanitizePathsToPortable('Edit C:\\Users\\alice\\app\\src\\main.ts', 'C:\\Users\\alice\\app');
    assert.equal(portableWin, 'Edit $REPO\\src\\main.ts');
    const materialized = materializePortablePaths(portableWin, bobRepo);
    assert.ok(materialized.endsWith(path.join('src', 'main.ts')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('EphemeralGrantBroker enforces signatures, TOFU, RBAC, owner preemption & key rotation', () => {
  const ownerSign = crypto.generateKeyPairSync('ed25519');
  const now = 1_700_000_000;
  let clock = now;
  const rotations = [];
  const preemptions = [];

  const broker = new EphemeralGrantBroker({
    nowFn: () => clock,
    onRotateGroupKey: (evt) => rotations.push(evt),
    onPreemptTurn: (evt) => preemptions.push(evt),
  });

  // TOFU pinning detects key change
  const pin1 = broker.pinPeerKeyTofu({
    groupId: 10,
    userId: 102,
    deviceId: 'bob-1',
    keyId: 'k-1',
    epoch: 1,
    signPublicKey: 'pub-a',
    dhPublicKey: 'dh-a',
  });
  assert.equal(pin1.keyChanged, false);
  const pin2 = broker.pinPeerKeyTofu({
    groupId: 10,
    userId: 102,
    deviceId: 'bob-1',
    keyId: 'k-2',
    epoch: 2,
    signPublicKey: 'pub-b',
    dhPublicKey: 'dh-b',
  });
  assert.equal(pin2.keyChanged, true);

  const grant = signSessionGrant(
    {
      grant_id: 'g-copilot-1',
      group_id: 10,
      session_id: 'sess-1',
      owner_user_id: 101,
      owner_device_id: 'alice-1',
      owner_key_id: 'ka-1',
      owner_epoch: 3,
      grantee_user_id: 102,
      grantee_device_id: 'bob-1',
      grantee_key_id: 'k-2',
      grantee_epoch: 2,
      role: 'copilot',
      expires_at: now + 600,
    },
    ownerSign.privateKey
  );

  // Tampered grant rejected
  const tampered = { ...grant, role: 'viewer' };
  assert.equal(verifySessionGrant(tampered, rawPubB64Url(ownerSign.publicKey), now).valid, false);

  broker.registerActiveGrant(grant, rawPubB64Url(ownerSign.publicKey));

  // Co-Pilot can send agent.message ONLY for grant.session_id, and CANNOT approve, rewind, or escalate autonomy
  assert.equal(
    broker.authorizeIncomingAction({
      grantId: 'g-copilot-1',
      senderUserId: 102,
      senderDeviceId: 'bob-1',
      messageType: 'agent.message',
      sessionId: 'sess-1',
    }).allowed,
    true
  );
  assert.equal(
    broker.authorizeIncomingAction({
      grantId: 'g-copilot-1',
      senderUserId: 102,
      senderDeviceId: 'bob-1',
      messageType: 'agent.message',
      sessionId: 'other-session',
    }).reason,
    'grant_session_mismatch'
  );
  for (const blockedType of ['agent.interaction.resolve', 'agent.rewind.execute', 'agent.autonomy.set', 'agent.workspace_file.fetch']) {
    assert.equal(
      broker.authorizeIncomingAction({
        grantId: 'g-copilot-1',
        senderUserId: 102,
        senderDeviceId: 'bob-1',
        messageType: blockedType,
        sessionId: 'sess-1',
      }).reason,
      'owner_only_action'
    );
  }

  // Turn lock & owner preemption
  assert.equal(
    broker.acquireTurn({ sessionId: 'sess-1', actor: 'teammate', userId: 102, grantId: 'g-copilot-1' }).acquired,
    true
  );
  assert.equal(
    broker.acquireTurn({ sessionId: 'sess-1', actor: 'teammate', userId: 103, grantId: 'g-other' }).acquired,
    false
  );
  const ownerTakeover = broker.acquireTurn({ sessionId: 'sess-1', actor: 'owner', userId: 101 });
  assert.equal(ownerTakeover.acquired, true);
  assert.equal(ownerTakeover.preempted, true);
  assert.equal(preemptions.length, 1);

  // Revoke forces immediate group key rotation
  const rev = broker.revokeGrant('g-copilot-1');
  assert.equal(rev.revoked, true);
  assert.equal(rev.rotated, true);
  assert.equal(rotations.length, 1);
  assert.equal(rotations[0].sessionId, 'sess-1');
});
