import { readFile } from 'node:fs/promises';
import { ATTACHMENT_HASH, ATTACHMENT_ID, attachmentRefForClient, isSessionAttachment, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS } from './sessionAttachmentStore.js';
import {
  decryptAttachmentBytes, encryptAttachmentBytes, prepareAttachmentPayload, sha256, shouldCompressMime, validBase64Length,
} from './attachmentCrypto.js';

const BLOB_ID = /^b_[a-f0-9]{32}$/;

function invalidAttachments() {
  return Object.assign(new Error('Invalid session attachments.'), { code: 'invalid_attachments' });
}

export function validateIncomingAttachmentRefs(attachments, { allowOss = true } = {}) {
  if (attachments == null) return [];
  if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS) throw invalidAttachments();
  const ids = new Set();
  return attachments.map(ref => {
    if (ref?.version !== 1 || typeof ref.attachmentId !== 'string' || !ATTACHMENT_ID.test(ref.attachmentId)
        || ids.has(ref.attachmentId) || typeof ref.sha256 !== 'string' || !ATTACHMENT_HASH.test(ref.sha256)
        || !Number.isSafeInteger(ref.size) || ref.size < 0 || ref.size > MAX_ATTACHMENT_BYTES) throw invalidAttachments();
    ids.add(ref.attachmentId);
    const fields = {
      version: 1, attachmentId: ref.attachmentId, size: ref.size, sha256: ref.sha256,
      transport: ref.transport,
    };
    if (ref.transport === 'local') return fields;
    const oss = ref.oss;
    if (ref.transport !== 'oss-e2ee' || !allowOss || typeof oss?.blobId !== 'string' || !BLOB_ID.test(oss.blobId)
        || oss.alg !== 'aes-256-gcm' || !ATTACHMENT_HASH.test(oss.cipherSha256)
        || !Number.isSafeInteger(oss.cipherSize) || oss.cipherSize < 16 || oss.cipherSize > MAX_ATTACHMENT_BYTES
        || !validBase64Length(oss.keyB64, 32) || !validBase64Length(oss.nonceB64, 12)
        || !Number.isFinite(Date.parse(oss.expiresAt)) || !['raw', 'gzip'].includes(ref.encoding)) throw invalidAttachments();
    return {
      ...fields,
      name: typeof ref.name === 'string' ? ref.name.slice(0, 255) : 'attachment',
      mime: typeof ref.mime === 'string' ? ref.mime.slice(0, 127) : 'application/octet-stream',
      encoding: ref.encoding,
      oss: {
        blobId: oss.blobId, alg: oss.alg, cipherSha256: oss.cipherSha256, cipherSize: oss.cipherSize,
        keyB64: oss.keyB64, nonceB64: oss.nonceB64, expiresAt: oss.expiresAt,
      },
    };
  });
}

async function grantFor(options, kind, body) {
  if (options.serverClient) return options.serverClient(kind, body);
  const url = new URL(`/cli/v1/attachments/${kind}-grant`, options.serverBaseUrl);
  const auth = typeof options.authHeaders === 'function' ? await options.authHeaders(url) : options.authHeaders;
  const response = await (options.fetchFn || fetch)(url, {
    method: 'POST', body: JSON.stringify(body),
    headers: { ...auth, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000), redirect: 'error',
  });
  if (!response.ok) throw new Error(`attachment_${kind}_grant_http_${response.status}`);
  return response.json();
}

function ossUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid_attachment_oss_url');
  return url;
}

export async function uploadAttachmentToOss(options) {
  const { filePath, blobMeta, sessionId, fetchFn = fetch } = options;
  const plaintext = await readFile(filePath);
  if (plaintext.length !== blobMeta.size || sha256(plaintext) !== blobMeta.sha256) throw new Error('attachment_plaintext_integrity_failed');
  const compress = shouldCompressMime(blobMeta.mime, blobMeta.name);
  const preparedPayload = await prepareAttachmentPayload(plaintext, compress);
  const cipherSize = preparedPayload.length + 16;
  const grant = await grantFor(options, 'upload', { cipher_size: cipherSize, ...(sessionId ? { session_id: sessionId } : {}) });
  if (!BLOB_ID.test(grant.blob_id) || grant.method !== 'POST' || grant.max_bytes !== cipherSize
      || grant.fields?.['x-oss-object-acl'] !== 'private' || !Number.isFinite(Date.parse(grant.object_expires_at))) {
    throw new Error('invalid_attachment_upload_grant');
  }
  const encrypted = await encryptAttachmentBytes(plaintext, { blobId: grant.blob_id, compress, preparedPayload });
  const form = new FormData();
  for (const [key, value] of Object.entries(grant.fields)) form.append(key, value);
  form.append('file', new Blob([encrypted.cipherBuf], { type: 'application/octet-stream' }), `${grant.blob_id}.enc`);
  const response = await fetchFn(ossUrl(grant.upload_url), {
    method: 'POST', body: form, signal: AbortSignal.timeout(60000), redirect: 'error',
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`attachment_oss_upload_http_${response.status}`);
  return { encoding: encrypted.encoding, oss: {
    blobId: grant.blob_id, alg: 'aes-256-gcm', cipherSize: encrypted.cipherSize, cipherSha256: encrypted.cipherSha256,
    keyB64: encrypted.keyB64, nonceB64: encrypted.nonceB64, expiresAt: grant.object_expires_at,
  } };
}

async function readCiphertext(response, size) {
  if (!response.body) throw new Error('attachment_cipher_size_mismatch');
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > size) throw new Error('attachment_cipher_size_mismatch');
      bytes.set(value, offset);
      offset += value.length;
    }
    if (offset !== size) throw new Error('attachment_cipher_size_mismatch');
    return bytes;
  } finally { await reader.cancel().catch(() => {}); }
}

export async function downloadAttachmentFromOss(options) {
  const { attachmentRef, fetchFn = fetch } = options;
  const { oss } = attachmentRef;
  let ciphertext;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const grant = await grantFor(options, 'download', { blob_id: oss.blobId });
      if (grant.blob_id !== oss.blobId) throw new Error('invalid_attachment_download_grant');
      const response = await fetchFn(ossUrl(grant.download_url), { signal: AbortSignal.timeout(60000), redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`attachment_oss_download_http_${response.status}`);
      }
      ciphertext = await readCiphertext(response, oss.cipherSize);
      break;
    } catch (error) { if (attempt === 1) throw error; }
  }
  const plaintext = await decryptAttachmentBytes(ciphertext, {
    ...oss, encoding: attachmentRef.encoding,
    expectedSha256: attachmentRef.sha256, expectedCipherSha256: oss.cipherSha256,
    maxPlainBytes: Math.max(1, attachmentRef.size),
  });
  if (plaintext.length !== attachmentRef.size) throw new Error('attachment_plaintext_size_mismatch');
  return plaintext;
}

export async function materializeIncomingAttachments({ conversationKey, attachments, store, serverClient, messageId, allowOss = true }) {
  const refs = validateIncomingAttachmentRefs(attachments, { allowOss });
  const staged = [];
  for (const ref of refs) {
    let item = store.getAttachment(conversationKey, ref.attachmentId);
    if (item) {
      if (item.ref.sha256 !== ref.sha256 || item.ref.size !== ref.size
          || sha256(await readFile(item.localPath)) !== ref.sha256) throw invalidAttachments();
      if (ref.oss && !item.ref.oss) {
        item = store.updateOssMeta(conversationKey, ref.attachmentId, ref.oss, ref.encoding);
      }
    } else if (ref.oss && serverClient) {
      const duplicate = store.findBySha256(conversationKey, ref.sha256).find(other => other.ref.size === ref.size);
      let buffer = duplicate ? await readFile(duplicate.localPath).catch(() => null) : null;
      if (!buffer || buffer.length !== ref.size || sha256(buffer) !== ref.sha256) {
        buffer = await downloadAttachmentFromOss({ attachmentRef: ref, serverClient });
      }
      item = store.stageBuffer({ ...ref, conversationKey, buffer, messageId, source: 'app' });
    } else throw invalidAttachments();
    staged.push(item);
  }
  if (messageId) {
    for (const item of staged) {
      if (item.ref.messageId) continue;
      store.associateMessage(conversationKey, item.ref.attachmentId, messageId);
      item.ref = { ...item.ref, messageId };
    }
  }
  return staged;
}

export class AttachmentRelayTransfers {
  #uploads = new Map();

  constructor(store, serverClient) {
    this.store = store;
    this.serverClient = serverClient;
  }

  list(conversationKey) {
    return this.store.listAttachments(conversationKey).filter(isSessionAttachment)
      .map(item => item.ref.oss && Date.parse(item.ref.oss.expiresAt) > Date.now()
        ? { ...item.ref, previewDataUrl: null } : attachmentRefForClient(item, { preview: false }));
  }

  async fetch(conversationKey, attachmentId, sessionId) {
    const item = this.store.getAttachment(conversationKey, attachmentId);
    if (!item) throw Object.assign(new Error('Attachment unavailable.'), { code: 'attachment_not_found' });
    const findUpload = () => this.store.findBySha256(conversationKey, item.ref.sha256)
      .find(other => other.ref.oss && Date.parse(other.ref.oss.expiresAt) > Date.now())?.ref;
    const pendingKey = `${conversationKey}\0${item.ref.sha256}`;
    let transfer = this.#uploads.get(pendingKey);
    if (!transfer) {
      transfer = Promise.resolve(findUpload()).then(existing => existing || uploadAttachmentToOss({
        serverClient: this.serverClient, filePath: item.localPath, blobMeta: item.ref, sessionId,
      })).finally(() => this.#uploads.delete(pendingKey));
      this.#uploads.set(pendingKey, transfer);
    }
    const { oss, encoding } = await transfer;
    return this.store.updateOssMeta(conversationKey, attachmentId, oss, encoding).ref;
  }

  async fetchWorkspaceFile(conversationKey, cwd, filePath, sessionId, { trustedArtifactDirs } = {}) {
    const staged = this.store.stageWorkspaceFile({ conversationKey, filePath, cwd, trustedArtifactDirs });
    const attachment = await this.fetch(conversationKey, staged.item.ref.attachmentId, sessionId);
    return {
      attachment,
      relativePath: staged.relativePath,
      mtimeMs: staged.mtimeMs,
    };
  }
}
