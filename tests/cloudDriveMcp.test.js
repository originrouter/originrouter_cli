import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, symlink, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudDriveClient, isSensitiveDrivePath } from '../src/drive/cloudDriveClient.js';
import { agentInjections, deviceToolGroups } from '../src/context/agentInjections.js';
import { agentGatewayMcpConfig } from '../src/mcp/agentGatewayConfig.js';
import { DeviceToolService } from '../src/mcp/deviceToolService.js';

test('sensitive paths are blocked from Cloud Drive upload', () => {
  assert.equal(isSensitiveDrivePath('/Users/alice/.ssh/id_rsa'), true);
  assert.equal(isSensitiveDrivePath('/repo/.env.production'), true);
  assert.equal(isSensitiveDrivePath('/repo/certs/server.pem'), true);
  assert.equal(isSensitiveDrivePath('/repo/config/db_secret.json'), true);
  assert.equal(isSensitiveDrivePath('/repo/reports/q4-summary.md'), false);
  assert.equal(isSensitiveDrivePath('/repo/src/main.dart'), false);
});

test('agentInjections enables drive group by default and respects opt-out', () => {
  assert.deepEqual(deviceToolGroups({}), ['remote_env', 'scheduled', 'drive']);
  assert.deepEqual(
    deviceToolGroups({ agent: { injections: { deviceTools: { remoteEnv: true, scheduled: false, drive: false } } } }),
    ['remote_env']
  );
  assert.equal(agentInjections({}).deviceTools.drive, true);

  const defaultCfg = agentGatewayMcpConfig('sess-1', {
    deviceTools: true,
    deviceToolGroups: ['remote_env', 'scheduled', 'drive'],
  });
  assert.equal(defaultCfg.args.some((a) => a.startsWith('--device-tool-groups=')), false);
  const subsetCfg = agentGatewayMcpConfig('sess-1', {
    deviceTools: true,
    deviceToolGroups: ['drive'],
  });
  assert.equal(subsetCfg.args.includes('--device-tool-groups=drive'), true);
});

test('DeviceToolService blocks sensitive drive.upload/download and passes session cwd', async () => {
  let approved = 0;
  let listed = 0;
  let lastUpload = null;
  let lastDownload = null;
  const service = new DeviceToolService({
    accountProvider: () => '/tmp/acct-1',
    broker: {
      authorize: async () => {
        approved++;
        return { account: '/tmp/acct-1' };
      },
    },
    registry: {
      subscribe: () => () => {},
      sessionFacts: () => ({ attached: true, supportsDeviceTools: true, cwd: '/workspace/proj' }),
    },
    drive: {
      listNodes: async (args) => {
        listed++;
        return { folders: [], files: [], args };
      },
      uploadFile: async (args) => {
        lastUpload = args;
        return { id: 'df_1', app_uri: 'originrouter://drive/file/df_1' };
      },
      downloadFile: async (args) => {
        lastDownload = args;
        return { fileId: args.fileId, savedPath: '/workspace/proj/out.txt' };
      },
    },
  });

  await assert.rejects(
    () => service.handle('sess-1', 'drive.upload', { localPath: '/Users/alice/.env' }),
    (err) => err.code === 'DRIVE_SENSITIVE_PATH_BLOCKED'
  );
  await assert.rejects(
    () => service.handle('sess-1', 'drive.download', { fileId: 'df_1', targetPath: '.env' }),
    (err) => err.code === 'DRIVE_SENSITIVE_PATH_BLOCKED'
  );
  assert.equal(approved, 0);

  const res = await service.handle('sess-1', 'drive.list', { view: 'recent' });
  assert.equal(approved, 1);
  assert.equal(listed, 1);
  assert.equal(res.args.view, 'recent');

  await service.handle('sess-1', 'drive.upload', { localPath: 'report.md', replaceFileId: 'df_existing' });
  assert.equal(lastUpload.baseDir, '/workspace/proj');
  assert.equal(lastUpload.localPath, 'report.md');
  assert.equal(lastUpload.replaceFileId, 'df_existing');

  await service.handle('sess-1', 'drive.download', { fileId: 'df_1', targetPath: 'out.txt' });
  assert.equal(lastDownload.baseDir, '/workspace/proj');
  assert.equal(lastDownload.targetPath, 'out.txt');
});

test('CloudDriveClient resolves baseDir, blocks sensitive symlinks, directory overwrites, and binary readFilePreview', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'or-drive-test-'));
  try {
    await writeFile(join(dir, '.env'), 'SECRET=1\n');
    await symlink(join(dir, '.env'), join(dir, 'innocent.txt'));
    await mkdir(join(dir, 'subdir'));

    const client = new CloudDriveClient({
      apiClient: async (path) => {
        if (path.includes('download-grant')) {
          return {
            file_id: 'df_img',
            name: 'shot.png',
            mime_type: 'image/png',
            size_bytes: 1234,
            download_url: 'https://example.invalid/shot.png',
            app_uri: 'originrouter://drive/file/df_img',
          };
        }
        return {};
      },
    });

    await assert.rejects(
      () => client.uploadFile({ localPath: 'innocent.txt', baseDir: dir }),
      (err) => err.code === 'DRIVE_SENSITIVE_PATH_BLOCKED'
    );
    await assert.rejects(
      () => client.downloadFile({ fileId: 'df_img', targetPath: 'subdir', baseDir: dir }),
      (err) => err.code === 'DRIVE_INVALID_TARGET'
    );

    const preview = await client.readFilePreview({ fileId: 'df_img' });
    assert.equal(preview.binary, true);
    assert.equal(preview.appUri, 'originrouter://drive/file/df_img');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CloudDriveClient.uploadBuffer forwards replace_file_id and replace_token', async () => {
  const calls = [];
  const client = new CloudDriveClient({
    apiClient: async (path, opts) => {
      calls.push({ path, opts });
      if (path === '/cli/v1/drive/files/upload-grant') {
        return {
          file_id: 'df_art_1',
          upload_url: 'https://oss.example.invalid/',
          fields: { key: 'drive/u/df_art_1/r_abc/chart.svg' },
          replace_token: 'tok.sig',
        };
      }
      if (path === '/cli/v1/drive/files/df_art_1/complete') {
        return {
          id: 'df_art_1',
          name: 'chart.svg',
          mime_type: 'image/svg+xml',
          size_bytes: 20,
          updated_at: 2000,
          app_uri: 'originrouter://drive/file/df_art_1',
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    },
    fetchFn: async () => new Response('', { status: 200 }),
  });

  const out = await client.uploadBuffer({
    bytes: Buffer.from('<svg viewBox="0 0 10 10"></svg>'),
    name: 'chart.svg',
    replaceFileId: 'df_art_1',
  });
  assert.equal(out.id, 'df_art_1');
  assert.equal(out.replaced, true);
  assert.equal(calls[0].opts.body.replace_file_id, 'df_art_1');
  assert.equal(calls[1].opts.body.replace_token, 'tok.sig');
});

test('CloudDriveClient.downloadFile blocks dangling symlinks and parent-dir symlinks to sensitive paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'or-drive-sec-'));
  try {
    const fakeSshDir = join(dir, '.ssh');
    await mkdir(fakeSshDir);
    await symlink(fakeSshDir, join(dir, 'innocent_dir'));
    await symlink(join(fakeSshDir, 'authorized_keys'), join(dir, 'dangling_out.txt'));

    const client = new CloudDriveClient({
      apiClient: async () => {
        throw new Error('apiClient should not be reached for blocked paths');
      },
    });

    await assert.rejects(
      () => client.downloadFile({ fileId: 'df_1', targetPath: 'innocent_dir/new_key', baseDir: dir }),
      (err) => err.code === 'DRIVE_SENSITIVE_PATH_BLOCKED',
    );
    await assert.rejects(
      () => client.downloadFile({ fileId: 'df_1', targetPath: 'dangling_out.txt', baseDir: dir }),
      (err) => err.code === 'DRIVE_SENSITIVE_PATH_BLOCKED',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
