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

export function resolveControlledWorkspacePath(filePath, { cwd, sessionDir, trustedNativeDir } = {}) {
  if (typeof filePath !== 'string' || !filePath || /[\u0000-\u001f\u007f]/u.test(filePath)) return null;
  try {
    const path = realpathSync(resolve(cwd || '.', filePath));
    if ([cwd, sessionDir, trustedNativeDir].filter(Boolean).every(root => !insideRealDirectory(root, path))) return null;
    if (sessionDir && insideRealDirectory(sessionDir, path) && !/^att_[a-zA-Z0-9_-]+_/.test(basename(path))) return null;
    const components = path.toLowerCase().split(sep);
    if (sessionDir && insideRealDirectory(resolve(sessionDir, '..'), path) && !insideRealDirectory(sessionDir, path)) return null;
    if (components.some(part => ['.ssh', '.aws', '.gnupg', '.azure', '.kube', '.git', '.gemini', '.claude', '.codex',
      '.originrouter', '.docker', '.pki', '.password-store', 'keychains'].includes(part))
        && ![sessionDir, trustedNativeDir].filter(Boolean).some(root => insideRealDirectory(root, path))) return null;
    if (/^(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|id_(?:rsa|ed25519|ecdsa)(?:\.|$))/i.test(basename(path))) return null;
    const stat = statSync(path);
    return stat.isFile() && stat.size <= MAX_ATTACHMENT_BYTES ? path : null;
  } catch { return null; }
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

export class SessionAttachmentStore {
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
    const dir = this.sessionDir(conversationKey);
    privateDirectory(dir);
    return dir;
  }

  #read(dir) {
    try {
      if (!lstatSync(this.root).isDirectory() || !lstatSync(dir).isDirectory()) return {};
      const fd = openSync(join(dir, 'manifest.json'), constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try { return JSON.parse(readFileSync(fd, 'utf8')).attachments || {}; }
      finally { closeSync(fd); }
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    }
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
      const entries = this.#read(dir);
      const result = mutate(entries);
      writeFileSync(temp, JSON.stringify({ version: 1, attachments: entries }), { flag: 'wx', mode: 0o600 });
      renameSync(temp, join(dir, 'manifest.json'));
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
    const mime = image?.mime || (ATTACHMENT_MIME.test(options.mime) && !/^image\//i.test(options.mime)
      ? options.mime.toLowerCase() : 'application/octet-stream');
    const localPath = join(dir, `${attachmentId}_${name}`);
    const ref = {
      version: 1, attachmentId, kind: image ? 'image' : 'file', name, mime,
      size: bytes.size, sha256: bytes.hash, ...(image ? { width: image.width, height: image.height } : {}),
      source: options.source === 'tui' ? 'tui' : 'app',
      messageId: options.messageId ?? null,
      createdAt: new Date().toISOString(), encoding: options.encoding || 'raw',
      previewDataUrl: image && options.source === 'tui' && bytes.size <= MAX_PREVIEW_BYTES
        ? `data:${mime};base64,${bytes.header.toString('base64')}` : null,
      transport: options.oss ? 'oss-e2ee' : options.source === 'tui' ? 'lazy' : 'local',
      oss: options.oss || null,
    };
    return this.#update(dir, entries => {
      const existing = entries[attachmentId];
      if (existing && existing.ref.sha256 !== ref.sha256) throw new Error('attachment_id_conflict');
      if (existing) return existing;
      try {
        commit(localPath);
        return entries[attachmentId] = { ref, localPath };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // A process can exit after staging the file and before publishing its manifest.
        if (!statSync(localPath).isFile() || sha256(readFileSync(localPath)) !== ref.sha256) throw error;
        return entries[attachmentId] = { ref, localPath };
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

  registerLocalFile({ conversationKey, filePath, cwd, source = 'tui', messageId, mime, name, trustedNativeDir, skipHashes }) {
    const sessionDir = this.sessionDir(conversationKey);
    const path = resolveControlledWorkspacePath(filePath, { cwd, sessionDir, trustedNativeDir });
    if (!path) return null;
    const existing = this.listAttachments(conversationKey).find(item => item.localPath === path);
    if (existing) return existing;
    if (insideRealDirectory(sessionDir, path)) return null;
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    let bytes;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_ATTACHMENT_BYTES) return null;
      bytes = readFileSync(fd);
    } finally { closeSync(fd); }
    const hash = sha256(bytes);
    if (skipHashes?.has(hash)) return null;
    return this.stageBuffer({
      conversationKey, source, messageId, name: name || basename(path), mime, buffer: bytes,
      attachmentId: `att_${sha256(`${messageId || ''}\0${hash}`).slice(0, 32)}`,
    });
  }

  listAttachments(conversationKey) {
    return Object.values(this.#read(this.sessionDir(conversationKey)));
  }

  getAttachment(conversationKey, attachmentId) {
    if (!ATTACHMENT_ID.test(attachmentId)) return null;
    const dir = this.sessionDir(conversationKey);
    const item = this.#read(dir)[attachmentId];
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
      item.ref = { ...item.ref, transport: 'oss-e2ee', oss, encoding };
      return item;
    });
  }

  associateMessage(conversationKey, attachmentId, messageId) {
    if (!messageId) return;
    this.#update(this.sessionDir(conversationKey), entries => {
      const item = entries[attachmentId];
      if (item && !item.ref.messageId) item.ref.messageId = messageId;
    });
  }

  deleteConversationAttachments(conversationKey) {
    if (!conversationKey) return;
    safeRmSync(this.sessionDir(conversationKey), { recursive: true });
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
