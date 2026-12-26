import { createHash } from 'node:crypto';
import { lstat, readFile, readlink, realpath, stat, writeFile, mkdir } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { captureRelayAccountContext, createDriveApiClient } from '../agent/bridgeReporter.js';

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const BINARY_MIME_PREFIXES = ['image/', 'video/', 'audio/'];
const BINARY_MIMES = new Set([
  'application/pdf',
  'application/zip',
  'application/gzip',
  'application/x-tar',
  'application/x-7z-compressed',
  'application/vnd.rar',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/msword',
]);

const SENSITIVE_SEGMENT_RE = /(^|[\\/])(\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.git-credentials|keychain)(\/|$)/i;
const SENSITIVE_NAME_RE = /^(\.env(\..+)?|\.npmrc|\.netrc|\.pypirc|id_rsa(\.pub)?|id_ed25519(\.pub)?|.*\.(pem|key|p12|pfx|jks|keystore))$/i;
const SENSITIVE_WORD_RE = /(secret|password|credential|private[_-]?key)/i;

const EXT_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  svg: 'image/svg+xml', pdf: 'application/pdf', md: 'text/markdown', markdown: 'text/markdown',
  txt: 'text/plain', log: 'text/plain', csv: 'text/csv', json: 'application/json',
  yaml: 'application/yaml', yml: 'application/yaml', html: 'text/html', htm: 'text/html',
};

function inferMimeType(name) {
  const dot = String(name || '').lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const ext = name.slice(dot + 1).toLowerCase();
  return EXT_MIME[ext] || 'application/octet-stream';
}

export function isSensitiveDrivePath(localPath) {
  const normalized = String(localPath || '').trim();
  if (!normalized) return true;
  if (SENSITIVE_SEGMENT_RE.test(normalized)) return true;
  const name = basename(normalized);
  if (SENSITIVE_NAME_RE.test(name)) return true;
  if (SENSITIVE_WORD_RE.test(name) && /\.(env|json|yaml|yml|txt|conf|ini|cfg)$/i.test(name)) {
    return true;
  }
  return false;
}

function combineSignal(timeoutMs, externalSignal) {
  const timer = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timer;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timer, externalSignal]);
  }
  return externalSignal;
}

function decodeUtf8Safe(buf) {
  // Trim incomplete trailing UTF-8 multi-byte sequence when a Range slice cuts
  // across a CJK/emoji character boundary.
  let end = buf.length;
  let cont = 0;
  while (end > 0 && cont < 3 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1;
    cont += 1;
  }
  if (end > 0 && cont > 0) {
    const lead = buf[end - 1];
    const expected =
      (lead & 0xe0) === 0xc0 ? 2 :
      (lead & 0xf0) === 0xe0 ? 3 :
      (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (cont + 1 < expected) {
      return buf.subarray(0, end - 1).toString('utf8');
    }
  } else if (end > 0) {
    const last = buf[end - 1];
    if ((last & 0xe0) === 0xc0 || (last & 0xf0) === 0xe0 || (last & 0xf8) === 0xf0) {
      return buf.subarray(0, end - 1).toString('utf8');
    }
  }
  return buf.toString('utf8');
}

export async function assertSafeDownloadTarget(dest) {
  if (isSensitiveDrivePath(dest)) {
    const err = new Error('Refusing to overwrite sensitive credential or secret path');
    err.code = 'DRIVE_SENSITIVE_PATH_BLOCKED';
    throw err;
  }
  // Reject symlinks directly (including dangling symlinks pointing into ~/.ssh or .env).
  try {
    const linkInfo = await lstat(dest);
    if (linkInfo.isSymbolicLink()) {
      const target = await readlink(dest).catch(() => '');
      const resolvedTarget = resolve(dirname(dest), target);
      if (isSensitiveDrivePath(resolvedTarget)) {
        const err = new Error('Refusing to overwrite sensitive credential or secret symlink');
        err.code = 'DRIVE_SENSITIVE_PATH_BLOCKED';
        throw err;
      }
      const err = new Error('Refusing to overwrite a symbolic link target');
      err.code = 'DRIVE_SENSITIVE_PATH_BLOCKED';
      throw err;
    }
    if (linkInfo.isDirectory()) {
      const err = new Error('Target path is an existing directory; specify a file path');
      err.code = 'DRIVE_INVALID_TARGET';
      throw err;
    }
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;
  }
  // Walk up parent directories to the nearest existing ancestor and resolve realpath
  // so `./symlink_to_ssh/authorized_keys` is blocked even before mkdir/writeFile.
  let probe = dirname(dest);
  for (;;) {
    try {
      const realAncestor = await realpath(probe);
      const remainder = relative(probe, dest);
      const realDest = remainder ? join(realAncestor, remainder) : realAncestor;
      if (isSensitiveDrivePath(realDest)) {
        const err = new Error('Refusing to write inside sensitive credential or secret directory');
        err.code = 'DRIVE_SENSITIVE_PATH_BLOCKED';
        throw err;
      }
      return realDest;
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
      const parent = dirname(probe);
      if (parent === probe) return dest;
      probe = parent;
    }
  }
}

export class CloudDriveClient {
  constructor({ stateDir, apiClient, fetchFn = fetch } = {}) {
    this.stateDir = stateDir;
    this.apiClient = apiClient || (stateDir ? createDriveApiClient(captureRelayAccountContext(stateDir)) : null);
    this.fetchFn = fetchFn;
  }

  async _request(path, { method = 'GET', body } = {}) {
    if (typeof this.apiClient !== 'function') {
      const err = new Error('Cloud Drive requires an active OriginRouter relay account session');
      err.code = 'DRIVE_AUTH_UNAVAILABLE';
      throw err;
    }
    return this.apiClient(path, { method, body });
  }

  async listNodes({ folderId = null, view = 'all', q = '', limit = 50, offset = 0 } = {}) {
    const params = new URLSearchParams({ view, limit: String(limit), offset: String(offset) });
    if (folderId) params.set('folder_id', folderId);
    if (q) params.set('q', q);
    return this._request(`/cli/v1/drive/nodes?${params.toString()}`);
  }

  async createFolder({ name, parentId = null }) {
    return this._request('/cli/v1/drive/folders', {
      method: 'POST',
      body: { name, ...(parentId ? { parent_id: parentId } : {}) },
    });
  }

  async uploadFile({ localPath, baseDir = null, folderId = null, name = null, retentionPolicy = 'temp_30d', replaceFileId = null, signal = null }) {
    const absPath = baseDir ? resolve(String(baseDir), String(localPath)) : resolve(String(localPath));
    if (isSensitiveDrivePath(absPath)) {
      const err = new Error('Refusing to upload sensitive credential or secret file to Cloud Drive');
      err.code = 'DRIVE_SENSITIVE_PATH_BLOCKED';
      throw err;
    }
    const real = await realpath(absPath);
    if (isSensitiveDrivePath(real)) {
      const err = new Error('Refusing to upload sensitive credential or secret file to Cloud Drive');
      err.code = 'DRIVE_SENSITIVE_PATH_BLOCKED';
      throw err;
    }
    const info = await stat(real);
    if (!info.isFile() || info.size < 1) {
      const err = new Error('Target path must be a non-empty regular file');
      err.code = 'DRIVE_INVALID_FILE';
      throw err;
    }
    if (info.size > MAX_UPLOAD_BYTES) {
      const err = new Error(`File exceeds maximum Cloud Drive upload size (${MAX_UPLOAD_BYTES} bytes)`);
      err.code = 'DRIVE_FILE_TOO_LARGE';
      throw err;
    }
    const bytes = await readFile(real);
    const fileName = (name && String(name).trim()) || basename(absPath);
    return this.uploadBuffer({
      bytes,
      name: fileName,
      folderId,
      retentionPolicy,
      sourceType: 'cli_mcp',
      replaceFileId,
      signal,
    });
  }

  async uploadBuffer({
    bytes,
    name,
    mimeType = null,
    folderId = null,
    retentionPolicy = 'temp_30d',
    sourceType = 'cli_mcp',
    replaceFileId = null,
    signal = null,
  }) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || '');
    if (buf.length < 1) {
      const err = new Error('Upload content must be non-empty');
      err.code = 'DRIVE_INVALID_FILE';
      throw err;
    }
    if (buf.length > MAX_UPLOAD_BYTES) {
      const err = new Error(`File exceeds maximum Cloud Drive upload size (${MAX_UPLOAD_BYTES} bytes)`);
      err.code = 'DRIVE_FILE_TOO_LARGE';
      throw err;
    }
    const fileName = String(name || '').trim();
    if (!fileName) {
      const err = new Error('Upload filename is required');
      err.code = 'DRIVE_INVALID_FILE';
      throw err;
    }
    const resolvedMime = mimeType || inferMimeType(fileName);
    const sha256 = createHash('sha256').update(buf).digest('hex');

    const grant = await this._request('/cli/v1/drive/files/upload-grant', {
      method: 'POST',
      body: {
        ...(folderId ? { folder_id: folderId } : {}),
        ...(replaceFileId ? { replace_file_id: replaceFileId } : {}),
        name: fileName,
        mime_type: resolvedMime,
        size_bytes: buf.length,
        sha256,
        retention_policy: retentionPolicy,
        source_type: sourceType,
      },
    });

    const form = new FormData();
    for (const [k, v] of Object.entries(grant.fields || {})) {
      form.append(k, String(v));
    }
    form.append('file', new Blob([buf], { type: resolvedMime }), fileName);
    const ossResp = await this.fetchFn(grant.upload_url, {
      method: 'POST',
      body: form,
      signal: combineSignal(60000, signal),
      redirect: 'error',
    });
    if (!ossResp.ok) {
      const err = new Error(`Cloud Drive OSS upload failed (HTTP ${ossResp.status})`);
      err.code = 'DRIVE_OSS_UPLOAD_FAILED';
      throw err;
    }

    const completed = await this._request(`/cli/v1/drive/files/${encodeURIComponent(grant.file_id)}/complete`, {
      method: 'POST',
      body: {
        sha256,
        ...(grant.replace_token ? { replace_token: grant.replace_token } : {}),
      },
    });
    return replaceFileId && completed && typeof completed === 'object'
      ? { ...completed, replaced: true }
      : completed;
  }

  async downloadFile({ fileId, targetPath, baseDir = null, signal = null }) {
    const dest = baseDir ? resolve(String(baseDir), String(targetPath)) : resolve(String(targetPath));
    const safeDest = await assertSafeDownloadTarget(dest);
    const grant = await this._request(`/cli/v1/drive/files/${encodeURIComponent(fileId)}/download-grant`, {
      method: 'POST',
    });
    const resp = await this.fetchFn(grant.download_url, {
      method: 'GET',
      signal: combineSignal(60000, signal),
      redirect: 'error',
    });
    if (!resp.ok) {
      const err = new Error(`Cloud Drive download failed (HTTP ${resp.status})`);
      err.code = 'DRIVE_OSS_DOWNLOAD_FAILED';
      throw err;
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    await mkdir(dirname(safeDest), { recursive: true });
    await writeFile(safeDest, buf);
    return {
      fileId: grant.file_id,
      name: grant.name,
      sizeBytes: buf.length,
      savedPath: safeDest,
    };
  }

  async readFilePreview({ fileId, maxBytes = 65536, signal = null }) {
    const grant = await this._request(`/cli/v1/drive/files/${encodeURIComponent(fileId)}/download-grant`, {
      method: 'POST',
    });
    const mime = String(grant.mime_type || inferMimeType(grant.name)).toLowerCase();
    const isSvg = mime === 'image/svg+xml' || String(grant.name || '').toLowerCase().endsWith('.svg');
    const isKnownBinary = !isSvg && (BINARY_MIME_PREFIXES.some((p) => mime.startsWith(p)) || BINARY_MIMES.has(mime));
    if (isKnownBinary) {
      return {
        fileId: grant.file_id,
        name: grant.name,
        mimeType: mime,
        totalSizeBytes: grant.size_bytes,
        binary: true,
        appUri: grant.app_uri || `originrouter://drive/file/${grant.file_id}`,
        note: 'Binary file cannot be read as UTF-8 text. Use drive_download to save locally or share appUri with the user.',
      };
    }
    const cap = Math.max(1024, Math.min(262144, Number(maxBytes) || 65536));
    const resp = await this.fetchFn(grant.download_url, {
      method: 'GET',
      headers: { Range: `bytes=0-${cap - 1}` },
      signal: combineSignal(20000, signal),
      redirect: 'error',
    });
    if (!resp.ok && resp.status !== 206) {
      const err = new Error(`Cloud Drive read failed (HTTP ${resp.status})`);
      err.code = 'DRIVE_OSS_DOWNLOAD_FAILED';
      throw err;
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    const sliced = buf.subarray(0, cap);
    const probe = sliced.subarray(0, Math.min(1024, sliced.length));
    if (probe.includes(0)) {
      return {
        fileId: grant.file_id,
        name: grant.name,
        mimeType: mime,
        totalSizeBytes: grant.size_bytes,
        binary: true,
        appUri: grant.app_uri || `originrouter://drive/file/${grant.file_id}`,
        note: 'Binary file cannot be read as UTF-8 text. Use drive_download to save locally or share appUri with the user.',
      };
    }
    return {
      fileId: grant.file_id,
      name: grant.name,
      mimeType: mime,
      totalSizeBytes: grant.size_bytes,
      truncated: grant.size_bytes > sliced.length,
      content: decodeUtf8Safe(sliced),
    };
  }

  async deleteFile({ fileId }) {
    return this._request(`/cli/v1/drive/files/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
    });
  }
}
