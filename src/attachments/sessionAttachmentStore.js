import {
  chmodSync, closeSync, constants, createWriteStream, fstatSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { probeImageDimensions, sha256 } from './attachmentCrypto.js';

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const MAX_ATTACHMENTS = 8;
export const MAX_PREVIEW_BYTES = 64 * 1024;
export const ATTACHMENT_ID = /^att_[a-zA-Z0-9_-]{1,92}$/;
export const ATTACHMENT_HASH = /^[a-f0-9]{64}$/;
export const ATTACHMENT_MIME = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
export const ATTACHMENT_CAPABILITIES = Object.freeze({
  attachments: true, image: true, file: true, embeddedContext: true,
  maxAttachmentBytes: 30 * 1024 * 1024, maxAttachments: MAX_ATTACHMENTS,
});

export function sanitizeAttachmentName(value) {
  const leaf = String(value || '').normalize('NFC').split(/[\\/]/).at(-1)
    .replace(/[^a-zA-Z0-9._\-\p{Script=Han}]/gu, '_').replace(/^\.+/, '');
  const extension = extname(leaf).slice(0, 16);
  // Reserve room for the attachment ID in the platform's 255-byte name limit.
  const stem = [...(extension ? leaf.slice(0, -extension.length) : leaf)].slice(0, 80 - extension.length);
  while (Buffer.byteLength(stem.join('') + extension) > 156) stem.pop();
  return stem.join('') + extension || 'attachment';
}

function safeConversationKey(value) {
  if (typeof value !== 'string' || !value) throw new Error('missing_attachment_conversation');
  return /^[a-zA-Z0-9_-]{1,120}$/.test(value) ? value : `conv-${sha256(value)}`;
}

export function isWithin(root, target) {
  const name = relative(root, target);
  return Boolean(name && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name));
}

function insideRealDirectory(directory, file) {
  try { return isWithin(realpathSync(directory), file); } catch { return false; }
}

const WORKSPACE_FILE_MIME_BY_EXT = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.json': 'application/json',
  '.jsonl': 'application/json',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.xml': 'application/xml',
  '.toml': 'text/plain',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.pdf': 'application/pdf',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.jsx': 'text/javascript',
  '.ts': 'text/plain',
  '.tsx': 'text/plain',
  '.py': 'text/x-python',
  '.dart': 'text/plain',
  '.go': 'text/plain',
  '.rs': 'text/plain',
  '.java': 'text/plain',
  '.kt': 'text/plain',
  '.swift': 'text/plain',
  '.sql': 'text/plain',
  '.sh': 'text/plain',
  '.bash': 'text/plain',
  '.zsh': 'text/plain',
  '.c': 'text/plain',
  '.h': 'text/plain',
  '.cpp': 'text/plain',
  '.hpp': 'text/plain',
  '.rb': 'text/plain',
  '.php': 'text/plain',
};

export function resolveWorkspaceFileMime(filePath) {
  return WORKSPACE_FILE_MIME_BY_EXT[extname(String(filePath || '')).toLowerCase()] || 'application/octet-stream';
}

function isPlausibleSvgBytes(header) {
  if (!Buffer.isBuffer(header) || header.length < 5) return false;
  const sample = header.subarray(0, Math.min(header.length, 8192)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (!/^(?:<\?xml\b|<!--|<!doctype\s+svg\b|<svg\b)/i.test(sample)) return false;
  return /<svg[\s>]/i.test(sample);
}

function matchTrustedArtifactRoot(realPath, trustedArtifactDirs) {
  if (!Array.isArray(trustedArtifactDirs) || !trustedArtifactDirs.length) return null;
  for (const root of trustedArtifactDirs) {
    if (!root || typeof root.dir !== 'string' || !root.dir.trim()) continue;
    let realRoot;
    try { realRoot = realpathSync(root.dir); } catch { continue; }
    if (!isWithin(realRoot, realPath)) continue;
    const rel = relative(realRoot, realPath);
    const relParts = rel.toLowerCase().split(sep);
    if (Array.isArray(root.blockedSegments) && root.blockedSegments.some(seg => relParts.includes(String(seg).toLowerCase()))) {
      return null;
    }
    if (root.allowedExts && root.allowedExts.size > 0) {
      const ext = extname(realPath).toLowerCase();
      if (!root.allowedExts.has(ext)) return null;
    }
    return {
      namespace: typeof root.namespace === 'string' && root.namespace.trim() ? root.namespace.trim() : 'artifacts',
      relativePath: rel.split(sep).join('/'),
    };
  }
  return null;
}

function resolveControlledWorkspaceFile(filePath, { cwd, sessionDir, trustedNativeDir, trustedArtifactDirs } = {}) {
  if (typeof filePath !== 'string' || !filePath || /[\u0000-\u001f\u007f]/u.test(filePath)) return null;
  try {
    const path = realpathSync(resolve(cwd || '.', filePath));
    const inSession = Boolean(sessionDir && insideRealDirectory(sessionDir, path));
    const inNative = Boolean(trustedNativeDir && insideRealDirectory(trustedNativeDir, path));
    const artifactRoot = !inSession && !inNative ? matchTrustedArtifactRoot(path, trustedArtifactDirs) : null;
    const inCwd = Boolean(cwd && insideRealDirectory(cwd, path));
    if (!inSession && !inNative && !artifactRoot && !inCwd) return null;
    if (inSession && !/^att_[a-zA-Z0-9_-]+_/.test(basename(path))) return null;
    if (sessionDir && !inSession && insideRealDirectory(resolve(sessionDir, '..'), path)) return null;
    const scopedParts = artifactRoot
      ? artifactRoot.relativePath.toLowerCase().split('/')
      : path.toLowerCase().split(sep);
    if (scopedParts.some(part => ['.ssh', '.aws', '.gnupg', '.azure', '.kube', '.git', '.gemini', '.claude', '.codex',
      '.originrouter', '.docker', '.pki', '.password-store', 'keychains'].includes(part))
        && !inSession && !inNative) return null;
    if (/^(?:\.env(?:\.|$)|.*\.env$|\.envrc$|\.npmrc$|\.netrc$|\.pypirc$|\.git-credentials$|\.pgpass$|\.my\.cnf$|\.htpasswd$|\.yarnrc\.yml$|id_(?:rsa|dsa|ed25519|ecdsa)(?:\.|$)|.*\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx|ovpn)$)/i.test(basename(path))) return null;
    const stat = statSync(path);
    return stat.isFile() && stat.size <= MAX_ATTACHMENT_BYTES ? { path, stat, inSession, artifactRoot, inCwd } : null;
  } catch { return null; }
}

export function resolveControlledWorkspacePath(filePath, scope) {
  return resolveControlledWorkspaceFile(filePath, scope)?.path ?? null;
}

function privateDirectory(path) {
  mkdirSync(path, { mode: 0o700, recursive: true });
  if (!lstatSync(path).isDirectory()) throw new Error('invalid_attachment_directory');
  if (process.platform !== 'win32') chmodSync(path, 0o700);
}

// On Windows, NTFS read-only files (mode 0o400) cause `rmSync` to fail with
// EPERM unless cleared first. Make staged files writable before removal.
function makeWritableTree(target) {
  let stat;
  try { stat = lstatSync(target); } catch { return; }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    try { chmodSync(target, 0o700); } catch {}
    let entries;
    try { entries = readdirSync(target); } catch { return; }
    for (const name of entries) makeWritableTree(join(target, name));
    return;
  }
  try { chmodSync(target, 0o600); } catch {}
}

function safeRmSync(target, { recursive = false } = {}) {
  if (process.platform === 'win32') makeWritableTree(target);
  rmSync(target, { recursive, force: true });
}

const waitCell = new Int32Array(new SharedArrayBuffer(4));
const manifestCacheLimit = 32;
const sourceKey = ({ path, ino = 0, ctimeMs = 0, mtimeMs, size }) =>
  `${path}\0${ino}\0${ctimeMs}\0${mtimeMs}\0${size}`;
const ALWAYS_REHASH_WORKSPACE_BYTES = 1024 * 1024;
const MAX_RETAINED_ARTIFACT_REVISIONS_PER_FILE = 2;

export class SessionAttachmentStore {
  #manifestCache = new Map();

  constructor(stateDir) {
    let directory = resolve(stateDir);
    try { directory = realpathSync(directory); } catch {}
    this.root = join(directory, 'attachments');
  }

  sessionDir(conversationKey) {
    return join(this.root, safeConversationKey(conversationKey));
  }

  ensureSessionDir(conversationKey) {
    privateDirectory(this.root);
    try { this.root = realpathSync(this.root); } catch {}
    const dir = this.sessionDir(conversationKey);
    privateDirectory(dir);
    return dir;
  }

  #read(dir) {
    const cached = this.#manifestCache.get(dir);
    this.#manifestCache.delete(dir);
    const manifestPath = join(dir, 'manifest.json');
    try {
      if (!lstatSync(this.root).isDirectory() || !lstatSync(dir).isDirectory()) return null;
      const stat = lstatSync(manifestPath);
      if (!stat.isFile()) throw new Error('invalid_attachment_manifest');
      if (cached?.ino === stat.ino && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        this.#manifestCache.set(dir, cached);
        return cached;
      }
      const fd = openSync(manifestPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try {
        const opened = fstatSync(fd);
        const entries = JSON.parse(readFileSync(fd, 'utf8')).attachments || {};
        return this.#rememberManifest(dir, opened, entries);
      } finally { closeSync(fd); }
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  #rememberManifest(dir, { ino, mtimeMs, size }, entries) {
    const byLocalPath = new Map();
    const bySource = new Map();
    for (const item of Object.values(entries)) {
      byLocalPath.set(item.localPath, item);
      if (item.source?.path) bySource.set(sourceKey(item.source), item);
    }
    const manifest = { ino, mtimeMs, size, entries, byLocalPath, bySource };
    this.#manifestCache.set(dir, manifest);
    if (this.#manifestCache.size > manifestCacheLimit) {
      this.#manifestCache.delete(this.#manifestCache.keys().next().value);
    }
    return manifest;
  }

  #update(dir, mutate) {
    const lock = join(dir, '.manifest-lock');
    const deadline = Date.now() + 2000;
    for (;;) {
      try { mkdirSync(lock, { mode: 0o700 }); break; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          if (Date.now() - statSync(lock).mtimeMs > 60000) rmSync(lock, { recursive: true, force: true });
        } catch (statError) { if (statError.code !== 'ENOENT') throw statError; }
        if (Date.now() >= deadline) throw new Error('attachment_manifest_busy');
        Atomics.wait(waitCell, 0, 0, 15);
      }
    }
    const temp = join(dir, `.manifest-${randomUUID()}.tmp`);
    try {
      const entries = { ...this.#read(dir)?.entries };
      const result = mutate(entries);
      writeFileSync(temp, JSON.stringify({ version: 1, attachments: entries }), { flag: 'wx', mode: 0o600 });
      const stat = lstatSync(temp);
      renameSync(temp, join(dir, 'manifest.json'));
      this.#rememberManifest(dir, stat, entries);
      return result;
    } finally {
      rmSync(temp, { force: true });
      rmSync(lock, { recursive: true, force: true });
    }
  }

  #stage(dir, options, bytes, commit) {
    const attachmentId = options.attachmentId ?? `att_${randomUUID().replaceAll('-', '')}`;
    if (!ATTACHMENT_ID.test(attachmentId)) throw new Error('invalid_attachment_id');
    const name = sanitizeAttachmentName(options.name);
    const image = probeImageDimensions(bytes.header);
    const allowSvg = options.source === 'artifact' && options.mime === 'image/svg+xml' && isPlausibleSvgBytes(bytes.header);
    const mime = image?.mime || (allowSvg
      ? 'image/svg+xml'
      : (ATTACHMENT_MIME.test(options.mime) && !/^image\//i.test(options.mime)
        ? options.mime.toLowerCase() : 'application/octet-stream'));
    const localPath = join(dir, `${attachmentId}_${name}`);
    const normalizedSource = options.source === 'artifact'
      ? 'artifact'
      : (options.source === 'tui' ? 'tui' : 'app');
    const ref = {
      version: 1, attachmentId, kind: (image || allowSvg) ? 'image' : 'file', name, mime,
      size: bytes.size, sha256: bytes.hash, ...(image ? { width: image.width, height: image.height } : {}),
      source: normalizedSource,
      messageId: options.messageId ?? null,
      createdAt: new Date().toISOString(), encoding: options.encoding || 'raw',
      previewDataUrl: image && normalizedSource === 'tui' && bytes.size <= MAX_PREVIEW_BYTES
        ? `data:${mime};base64,${bytes.header.toString('base64')}` : null,
      transport: options.oss ? 'oss-e2ee' : normalizedSource !== 'app' ? 'lazy' : 'local',
      oss: options.oss || null,
    };
    return this.#update(dir, entries => {
      const existing = entries[attachmentId];
      if (existing && existing.ref.sha256 !== ref.sha256) throw new Error('attachment_id_conflict');
      const source = options.sourceFile;
      if (existing) {
        let onDisk = false;
        try { onDisk = lstatSync(existing.localPath).isFile(); } catch {}
        if (onDisk) return source ? entries[attachmentId] = { ...existing, source } : existing;
      }
      const item = { ref, localPath, ...(source ? { source } : {}) };
      try {
        commit(localPath);
        return entries[attachmentId] = item;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // A process can exit after staging the file and before publishing its manifest.
        if (!statSync(localPath).isFile() || sha256(readFileSync(localPath)) !== ref.sha256) throw error;
        return entries[attachmentId] = item;
      }
    });
  }

  stageBuffer({ conversationKey, buffer, ...options }) {
    if (!Buffer.isBuffer(buffer) || buffer.length > MAX_ATTACHMENT_BYTES) throw new Error('attachment_size_out_of_range');
    const dir = this.ensureSessionDir(conversationKey);
    const mode = process.platform === 'win32' ? 0o600 : 0o400;
    return this.#stage(dir, options, { header: buffer, size: buffer.length, hash: sha256(buffer) },
      path => writeFileSync(path, buffer, { flag: 'wx', mode }));
  }

  async stageStream({ conversationKey, stream, expectedSha256, ...options }) {
    if (!ATTACHMENT_HASH.test(expectedSha256)) throw new Error('invalid_attachment_sha256');
    const dir = this.ensureSessionDir(conversationKey);
    const temp = join(dir, `.upload-${randomUUID()}.tmp`);
    const hash = createHash('sha256');
    const headers = [];
    let headerBytes = 0;
    let size = 0;
    const count = new Transform({
      transform(chunk, _, done) {
        size += chunk.length;
        if (size > MAX_ATTACHMENT_BYTES) return done(new Error('attachment_size_out_of_range'));
        hash.update(chunk);
        if (headerBytes < MAX_PREVIEW_BYTES) {
          const header = chunk.subarray(0, MAX_PREVIEW_BYTES - headerBytes);
          headers.push(header);
          headerBytes += header.length;
        }
        done(null, chunk);
      },
    });
    // Closing the request itself on a failing pipeline prevents the API
    // from returning the quota error to a client that is still uploading.
    const abort = error => count.destroy(error);
    stream.once('error', abort);
    stream.pipe(count);
    try {
      await pipeline(count, createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
      if (hash.digest('hex') !== expectedSha256) throw new Error('attachment_plaintext_integrity_failed');
      return this.#stage(dir, options, { header: Buffer.concat(headers), size, hash: expectedSha256 },
        path => {
          renameSync(temp, path);
          if (process.platform !== 'win32') {
            try { chmodSync(path, 0o400); } catch {}
          }
        });
    } finally {
      stream.unpipe(count);
      stream.removeListener('error', abort);
      safeRmSync(temp);
    }
  }

  registerLocalFile({ conversationKey, filePath, cwd, source = 'tui', messageId, mime, resolveMime, name, trustedNativeDir, skipHashes }) {
    const sessionDir = this.sessionDir(conversationKey);
    const file = resolveControlledWorkspaceFile(filePath, { cwd, sessionDir, trustedNativeDir });
    if (!file) return null;
    const { path, stat, inSession } = file;
    const manifest = this.#read(sessionDir);
    const existing = manifest?.byLocalPath.get(path) ||
      manifest?.bySource.get(sourceKey({ path, mtimeMs: stat.mtimeMs, size: stat.size }));
    if (existing) return skipHashes?.has(existing.ref.sha256) ? null : existing;
    if (inSession) return null;
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    let bytes;
    let sourceFile;
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.size > MAX_ATTACHMENT_BYTES) return null;
      bytes = readFileSync(fd);
      const after = fstatSync(fd);
      if (bytes.length > MAX_ATTACHMENT_BYTES) return null;
      if (before.mtimeMs === after.mtimeMs && before.size === after.size && after.size === bytes.length) {
        sourceFile = { path, mtimeMs: after.mtimeMs, size: after.size };
      }
    } finally { closeSync(fd); }
    const hash = sha256(bytes);
    if (skipHashes?.has(hash)) return null;
    const dir = this.ensureSessionDir(conversationKey);
    const mode = process.platform === 'win32' ? 0o600 : 0o400;
    return this.#stage(dir, {
      source, sourceFile, messageId, name: name || basename(path), mime: mime ?? resolveMime?.(path),
      attachmentId: `att_${sha256(`${messageId || ''}\0${hash}`).slice(0, 32)}`,
    }, { header: bytes, size: bytes.length, hash },
    target => writeFileSync(target, bytes, { flag: 'wx', mode }));
  }

  /**
   * Returns controlled metadata for a workspace file without reading its bytes
   * or staging a snapshot, letting remote mobile clients inspect large
   * non-previewable binaries (e.g. 30 MB PDFs/ZIPs) with zero OSS transfer
   * until the user explicitly requests download or Cloud Drive upload.
   */
  statWorkspaceFile({ filePath, cwd, trustedArtifactDirs }) {
    const hasCwd = typeof cwd === 'string' && Boolean(cwd.trim());
    const hasRoots = Array.isArray(trustedArtifactDirs) && trustedArtifactDirs.length > 0;
    if ((!hasCwd && !hasRoots) || typeof filePath !== 'string' || !filePath.trim() || filePath.length > 4096) {
      throw Object.assign(new Error('Workspace file unavailable.'), { code: 'workspace_file_unavailable' });
    }
    const file = resolveControlledWorkspaceFile(filePath, { cwd: hasCwd ? cwd : undefined, trustedArtifactDirs });
    if (!file || file.inSession) {
      throw Object.assign(new Error('Workspace file unavailable.'), { code: 'workspace_file_unavailable' });
    }
    const { path, stat, artifactRoot, inCwd } = file;
    const relativePath = artifactRoot && !inCwd
      ? `${artifactRoot.namespace}/${artifactRoot.relativePath}`
      : relative(realpathSync(cwd), path).split(sep).join('/');
    return {
      relativePath,
      name: basename(path),
      mime: resolveWorkspaceFileMime(path),
      size: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
    };
  }

  /**
   * Stages the current disk contents of a controlled file inside [cwd] or
   * declared [trustedArtifactDirs] for on-demand Native Remote Artifact
   * inspection.
   *
   * Unlike [registerLocalFile], staged artifacts use `source: 'artifact'` and
   * `messageId: null` so they never pollute user chat attachments, preserve
   * SVG MIME types when content is verified XML/SVG, and automatically create
   * a fresh revision whenever the underlying file's mtime/size changes.
   */
  stageWorkspaceFile({ conversationKey, filePath, cwd, trustedArtifactDirs }) {
    const hasCwd = typeof cwd === 'string' && Boolean(cwd.trim());
    const hasRoots = Array.isArray(trustedArtifactDirs) && trustedArtifactDirs.length > 0;
    if ((!hasCwd && !hasRoots) || typeof filePath !== 'string' || !filePath.trim() || filePath.length > 4096) {
      throw Object.assign(new Error('Workspace file unavailable.'), { code: 'workspace_file_unavailable' });
    }
    const sessionDir = this.sessionDir(conversationKey);
    const file = resolveControlledWorkspaceFile(filePath, { cwd: hasCwd ? cwd : undefined, sessionDir, trustedArtifactDirs });
    if (!file || file.inSession) {
      throw Object.assign(new Error('Workspace file unavailable.'), { code: 'workspace_file_unavailable' });
    }
    const { path, stat, artifactRoot, inCwd } = file;
    const relativePath = artifactRoot && !inCwd
      ? `${artifactRoot.namespace}/${artifactRoot.relativePath}`
      : relative(realpathSync(cwd), path).split(sep).join('/');
    const manifest = this.#read(sessionDir);
    // For files <= 1 MB, always read & re-hash so same-ms / same-length edits
    // (such as changing a hex color in an SVG) never serve stale cached bytes.
    const existing = stat.size > ALWAYS_REHASH_WORKSPACE_BYTES
      ? manifest?.bySource.get(sourceKey({
        path, ino: stat.ino, ctimeMs: stat.ctimeMs, mtimeMs: stat.mtimeMs, size: stat.size,
      }))
      : null;
    if (existing && existing.ref.source === 'artifact') {
      try {
        if (lstatSync(existing.localPath).isFile()) {
          return { item: existing, relativePath, mtimeMs: Math.round(stat.mtimeMs) };
        }
      } catch {}
    }
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    let bytes;
    let sourceFile;
    let mtimeMs = stat.mtimeMs;
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.size > MAX_ATTACHMENT_BYTES) {
        throw Object.assign(new Error('Workspace file unavailable.'), { code: 'workspace_file_unavailable' });
      }
      bytes = readFileSync(fd);
      const after = fstatSync(fd);
      if (bytes.length > MAX_ATTACHMENT_BYTES) {
        throw Object.assign(new Error('Workspace file unavailable.'), { code: 'workspace_file_unavailable' });
      }
      mtimeMs = after.mtimeMs;
      if (before.mtimeMs === after.mtimeMs && before.size === after.size && after.size === bytes.length) {
        sourceFile = { path, ino: after.ino, ctimeMs: after.ctimeMs, mtimeMs: after.mtimeMs, size: after.size };
      }
    } finally { closeSync(fd); }
    const hash = sha256(bytes);
    const dir = this.ensureSessionDir(conversationKey);
    const mode = process.platform === 'win32' ? 0o600 : 0o400;
    const item = this.#stage(dir, {
      source: 'artifact',
      sourceFile,
      messageId: null,
      name: basename(path),
      mime: resolveWorkspaceFileMime(path),
      attachmentId: `att_ws_${sha256(`${relativePath}\0${hash}`).slice(0, 28)}`,
    }, { header: bytes, size: bytes.length, hash },
    target => writeFileSync(target, bytes, { flag: 'wx', mode }));
    this.#pruneOldArtifactRevisions(dir, path, item.ref.attachmentId);
    return { item, relativePath, mtimeMs: Math.round(mtimeMs) };
  }

  #pruneOldArtifactRevisions(dir, sourcePath, keepAttachmentId) {
    try {
      const manifest = this.#read(dir);
      if (!manifest) return;
      const sameFile = Object.values(manifest.entries)
        .filter(entry => entry.ref.source === 'artifact' && entry.source?.path === sourcePath)
        .sort((a, b) => Date.parse(b.ref.createdAt || '') - Date.parse(a.ref.createdAt || ''));
      if (sameFile.length <= MAX_RETAINED_ARTIFACT_REVISIONS_PER_FILE) return;
      const toRemove = sameFile
        .slice(MAX_RETAINED_ARTIFACT_REVISIONS_PER_FILE)
        .filter(entry => entry.ref.attachmentId !== keepAttachmentId);
      if (!toRemove.length) return;
      const removeIds = new Set(toRemove.map(entry => entry.ref.attachmentId));
      this.#update(dir, entries => {
        for (const id of removeIds) delete entries[id];
      });
      for (const entry of toRemove) {
        try { safeRmSync(entry.localPath); } catch {}
      }
    } catch {}
  }

  listAttachments(conversationKey) {
    return Object.values(this.#read(this.sessionDir(conversationKey))?.entries ?? {});
  }

  getAttachment(conversationKey, attachmentId) {
    if (!ATTACHMENT_ID.test(attachmentId)) return null;
    const dir = this.sessionDir(conversationKey);
    const item = this.#read(dir)?.entries[attachmentId];
    if (!item || resolveControlledWorkspacePath(item.localPath, { sessionDir: dir }) !== item.localPath) return null;
    try { const now = new Date(); utimesSync(dir, now, now); } catch {}
    return item;
  }

  findBySha256(conversationKey, hash) {
    return this.listAttachments(conversationKey).filter(item => item.ref.sha256 === hash);
  }

  updateOssMeta(conversationKey, attachmentId, oss, encoding) {
    return this.#update(this.sessionDir(conversationKey), entries => {
      const item = entries[attachmentId];
      if (!item) throw new Error('attachment_not_found');
      return entries[attachmentId] = { ...item, ref: { ...item.ref, transport: 'oss-e2ee', oss, encoding } };
    });
  }

  associateMessage(conversationKey, attachmentId, messageId) {
    if (!messageId) return;
    this.#update(this.sessionDir(conversationKey), entries => {
      const item = entries[attachmentId];
      if (item && !item.ref.messageId) entries[attachmentId] = { ...item, ref: { ...item.ref, messageId } };
    });
  }

  deleteConversationAttachments(conversationKey) {
    if (!conversationKey) return;
    const dir = this.sessionDir(conversationKey);
    this.#manifestCache.delete(dir);
    safeRmSync(dir, { recursive: true });
  }
}

export function isSessionAttachment({ ref }) {
  return ref.source === 'tui' || Boolean(ref.messageId);
}

export function attachmentRefForClient(item, { local = false, preview = true } = {}) {
  return {
    ...item.ref, oss: null, transport: local ? 'local' : 'lazy',
    previewDataUrl: preview ? item.ref.previewDataUrl : null,
  };
}

export function pruneExpiredAttachments(stateDir, {
  maxAgeDays = 60, maxTotalBytes = 1024 * 1024 * 1024, activeConversationKeys = [], now = Date.now(),
} = {}) {
  const store = new SessionAttachmentStore(stateDir);
  const active = new Set(activeConversationKeys.filter(Boolean).map(safeConversationKey));
  let folders;
  try {
    if (!lstatSync(store.root).isDirectory()) return [];
    folders = readdirSync(store.root, { withFileTypes: true });
  } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const entries = folders.filter(entry => entry.isDirectory()).flatMap(entry => {
    const path = join(store.root, entry.name);
    try {
      const mtime = statSync(path).mtimeMs;
      const size = readdirSync(path, { withFileTypes: true }).filter(file => file.isFile())
        .reduce((sum, file) => sum + statSync(join(path, file.name)).size, 0);
      return [{ key: entry.name, mtime, size, path }];
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }).sort((a, b) => a.mtime - b.mtime);
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  const removed = [];
  for (const entry of entries) {
    if (active.has(entry.key) || (now - entry.mtime <= maxAgeDays * 86400000 && total <= maxTotalBytes)) continue;
    safeRmSync(entry.path, { recursive: true });
    total -= entry.size;
    removed.push(entry.key);
  }
  return removed;
}
