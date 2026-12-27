import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { computeRepoFingerprint } from '../src/team/repoFingerprint.js';
import { RepoRadarCoordinator, scanDirtyPaths } from '../src/team/repoRadar.js';
import {
  estimateKitTokenCost,
  installSharedKitItem,
  prepareSharedKitExport,
  SharedKitSidecarStore,
} from '../src/team/sharedKit.js';
import {
  detectStaleMemories,
  formatProjectBrainInjection,
  selectScopedMemories,
} from '../src/team/projectBrain.js';

function initGitRepo(dir, remoteUrl = 'git@github.com:acme/radar-test.git') {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'src', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'auth', 'login.ts'), 'export const v = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir, stdio: 'ignore' });
}

test('RepoRadar detects dirty paths, honors stealth/TTL, and blocks or warns on write collision', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'or-radar-'));
  try {
    const repo = path.join(tmp, 'repo');
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'src', 'auth', 'login.ts'), 'export const v = 2;\n');

    const scan = scanDirtyPaths(repo);
    assert.deepEqual(scan.dirtyRelPaths, ['src/auth/login.ts']);

    let now = 1_700_000_000_000;
    const radar = new RepoRadarCoordinator({
      localUserId: 101,
      localDeviceId: 'dev-alice',
      mode: 'block',
      stealth: false,
      nowFn: () => now,
    });

    const outbound = radar.buildOutboundPresence(repo, { intentTitle: 'Fix login' });
    assert.equal(outbound.type, 'team.radar.update');
    assert.deepEqual(outbound.dirty_rel_paths, ['src/auth/login.ts']);

    radar.setStealth(true);
    assert.equal(radar.buildOutboundPresence(repo), null);

    // Ingest Bob editing src/auth/login.ts
    const fp = computeRepoFingerprint(repo).repoFingerprint;
    radar.ingestPeerPresence({
      userId: 102,
      displayName: 'Bob',
      deviceId: 'dev-bob',
      repoFingerprint: fp,
      branch: 'feat/oauth',
      dirtyRelPaths: ['src/auth/login.ts'],
      intentTitle: 'Refactor OAuth',
    });

    // Block mode denies write without override
    const blocked = await radar.evaluateWriteCollision({
      workspaceDir: repo,
      targetPath: path.join(repo, 'src', 'auth', 'login.ts'),
    });
    assert.equal(blocked.decision, 'deny');
    assert.match(blocked.reason, /Bob/);

    // Interactive override allows once
    const overridden = await radar.evaluateWriteCollision({
      workspaceDir: repo,
      targetPath: 'src/auth/login.ts',
      interactivePromptFn: async () => 'allow_once',
    });
    assert.equal(overridden.decision, 'allow');
    assert.equal(overridden.overriddenByUser, true);

    // Warn mode allows with warning
    radar.setMode('warn');
    const warned = await radar.evaluateWriteCollision({
      workspaceDir: repo,
      targetPath: 'src/auth/login.ts',
    });
    assert.equal(warned.decision, 'allow');
    assert.ok(warned.warning);

    // After 6 minutes, Bob's presence decays automatically
    radar.setMode('block');
    now += 6 * 60 * 1000;
    const decayed = await radar.evaluateWriteCollision({
      workspaceDir: repo,
      targetPath: 'src/auth/login.ts',
    });
    assert.equal(decayed.decision, 'allow');
    assert.equal(radar.listActivePeers(fp).length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SharedKit strips MCP secrets, enforces hook review, and keeps native configs spotless', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'or-kit-'));
  try {
    // Reject secret in MCP args
    assert.throws(
      () =>
        prepareSharedKitExport({
          kind: 'mcp_template',
          name: 'bad-mcp',
          sourceConfig: { command: 'npx', args: ['sk-ant-1234567890abcdef12345678'] },
        }),
      (err) => err.code === 'shared_kit_secret_detected'
    );

    // Clean export strips env values to envSchema
    const exportedMcp = prepareSharedKitExport({
      kind: 'mcp_template',
      name: 'postgres-readonly',
      sourceConfig: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-postgres'],
        env: { PG_CONN: 'super-secret-value-never-exported' },
      },
    });
    assert.ok(!JSON.stringify(exportedMcp).includes('super-secret-value'));
    assert.equal(exportedMcp.payload.envSchema[0].key, 'PG_CONN');

    const sidecar = new SharedKitSidecarStore(path.join(tmp, 'sidecar.json'));

    // Install MCP requires local env secret
    assert.throws(
      () =>
        installSharedKitItem({
          groupId: 10,
          item: { id: 'kit_1', version: 1, ...exportedMcp },
          workspaceDir: tmp,
          localEnvValues: {},
          sidecarStore: sidecar,
        }),
      (err) => err.code === 'missing_mcp_env_secrets'
    );

    const installed = installSharedKitItem({
      groupId: 10,
      item: { id: 'kit_1', version: 2, ...exportedMcp },
      workspaceDir: tmp,
      localEnvValues: { PG_CONN: 'bob-local-conn' },
      sidecarStore: sidecar,
    });
    const mcpJson = JSON.parse(fs.readFileSync(installed.installedPath, 'utf8'));
    assert.deepEqual(Object.keys(mcpJson.mcpServers['postgres-readonly']).sort(), [
      'args',
      'command',
      'env',
    ]);
    assert.equal('_source' in mcpJson.mcpServers['postgres-readonly'], false);
    assert.equal(sidecar.read().items.kit_1.version, 2);

    // Hook requires explicit review approval
    const exportedHook = prepareSharedKitExport({
      kind: 'hook',
      name: 'lint-check',
      sourceConfig: { event: 'PreToolUse', command: 'npm run lint' },
    });
    assert.equal(exportedHook.requires_review, true);
    assert.throws(
      () =>
        installSharedKitItem({
          groupId: 10,
          item: { id: 'kit_h1', version: 1, ...exportedHook },
          workspaceDir: tmp,
          explicitHookApproved: false,
          sidecarStore: sidecar,
        }),
      (err) => err.code === 'hook_explicit_review_required'
    );

    const installedHook = installSharedKitItem({
      groupId: 10,
      item: { id: 'kit_h1', version: 1, ...exportedHook },
      workspaceDir: tmp,
      explicitHookApproved: true,
      sidecarStore: sidecar,
    });
    assert.ok(fs.existsSync(installedHook.installedPath));
    assert.ok(estimateKitTokenCost([exportedMcp]) > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ProjectBrain injects only matching scoped memories, saves tokens, and detects git staleness', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'or-brain-'));
  try {
    const repo = path.join(tmp, 'repo');
    initGitRepo(repo);
    const initialCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();

    const memories = [
      {
        id: 1,
        status: 'group_active',
        path_globs: ['src/auth/**'],
        verified_commit: initialCommit,
        hit_count: 5,
        content: 'Never log raw OAuth tokens in auth module.',
      },
      {
        id: 2,
        status: 'group_stale',
        path_globs: ['src/auth/**'],
        verified_commit: initialCommit,
        hit_count: 10,
        content: 'Stale convention that must NOT be injected.',
      },
      ...Array.from({ length: 18 }, (_, i) => ({
        id: 100 + i,
        status: 'group_active',
        path_globs: [`src/module_${i}/**`],
        verified_commit: initialCommit,
        hit_count: 1,
        content: `Module ${i} specific long convention details about internal state machine invariants and caching.`,
      })),
    ];

    const selection = selectScopedMemories({
      memories,
      activeRelPaths: ['src/auth/login.ts'],
      topK: 5,
    });
    assert.equal(selection.injectedCount, 1);
    assert.equal(selection.selected[0].id, 1);
    assert.ok(selection.savedPercent > 85);

    const promptBlock = formatProjectBrainInjection(selection);
    assert.match(promptBlock, /<team_project_brain>/);
    assert.match(promptBlock, /Never log raw OAuth tokens/);
    assert.ok(!promptBlock.includes('Stale convention'));

    // Commit a change inside src/auth/ -> memory #1 is flagged stale!
    fs.writeFileSync(path.join(repo, 'src', 'auth', 'login.ts'), 'export const v = 3;\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'touch auth'], { cwd: repo, stdio: 'ignore' });

    const staleIds = detectStaleMemories(repo, memories);
    assert.deepEqual(staleIds, [1]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
