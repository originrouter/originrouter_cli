import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { extname } from 'node:path';
import { gzip, gunzip } from 'node:zlib';
import { promisify } from 'node:util';

const gzipBytes = promisify(gzip);
const gunzipBytes = promisify(gunzip);
const compressedExtensions = new Set('.png .jpg .jpeg .webp .gif .pdf .zip .gz .tar .mp4 .docx .xlsx'.split(' '));
const textExtensions = new Set('.ts .js .py .dart .go .rs .java .c .cpp .h .md .yaml .yml .csv .log .sql .sh .toml .txt'.split(' '));
const aad = blobId => Buffer.from(`originrouter:attachment:v1:${blobId}`);
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function shouldCompressMime(mime, name) {
  const extension = extname(name || '').toLowerCase();
  return !compressedExtensions.has(extension) && (
    /^text\//i.test(mime) || /^application\/(?:json|xml)(?:;|$)/i.test(mime) || textExtensions.has(extension)
  );
}

export async function prepareAttachmentPayload(plaintext, compress) {
  return compress ? gzipBytes(plaintext) : plaintext;
}

export async function encryptAttachmentBytes(plaintext, {
  blobId, compress = false, preparedPayload, key = randomBytes(32), nonce = randomBytes(12),
}) {
  const payload = preparedPayload ?? await prepareAttachmentPayload(plaintext, compress);
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(aad(blobId));
  const cipherBuf = Buffer.concat([cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
  return {
    cipherBuf, keyB64: key.toString('base64'), nonceB64: nonce.toString('base64'),
    sha256: sha256(plaintext), cipherSha256: sha256(cipherBuf),
    encoding: compress ? 'gzip' : 'raw', size: plaintext.length, cipherSize: cipherBuf.length,
  };
}

export function validBase64Length(value, length) {
  if (typeof value !== 'string' || value.length !== 4 * Math.ceil(length / 3)) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === length && bytes.toString('base64') === value;
}

export async function decryptAttachmentBytes(cipherBuf, {
  blobId, keyB64, nonceB64, encoding, expectedSha256, expectedCipherSha256,
  maxPlainBytes = 64 * 1024 * 1024,
}) {
  if (cipherBuf.length < 16 || sha256(cipherBuf) !== expectedCipherSha256 ||
      !validBase64Length(keyB64, 32) || !validBase64Length(nonceB64, 12)) {
    throw new Error('attachment_cipher_integrity_failed');
  }
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(keyB64, 'base64'),
    Buffer.from(nonceB64, 'base64'), { authTagLength: 16 });
  decipher.setAAD(aad(blobId));
  decipher.setAuthTag(cipherBuf.subarray(-16));
  const payload = Buffer.concat([decipher.update(cipherBuf.subarray(0, -16)), decipher.final()]);
  if (encoding !== 'gzip' && encoding !== 'raw') throw new Error('invalid_attachment_encoding');
  const plaintext = encoding === 'gzip' ? await gunzipBytes(payload, { maxOutputLength: maxPlainBytes }) : payload;
  if (plaintext.length > maxPlainBytes || sha256(plaintext) !== expectedSha256) {
    throw new Error('attachment_plaintext_integrity_failed');
  }
  return plaintext;
}

function jpegSize(buf) {
  let i = 2;
  while (i + 3 < buf.length && buf[i++] === 0xff) {
    while (buf[i] === 0xff) i++;
    const marker = buf[i++];
    if (marker === 0xda || marker === 0xd9 || i + 2 > buf.length) return null;
    const size = buf.readUInt16BE(i);
    if (size < 2 || i + size > buf.length) return null;
    if ([0xc0, 0xc1, 0xc2, 0xc3].includes(marker) && size >= 7) {
      return [buf.readUInt16BE(i + 5), buf.readUInt16BE(i + 3)];
    }
    i += size;
  }
  return null;
}

export function probeImageDimensions(buf) {
  let size;
  let mime;
  if (buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      buf.toString('ascii', 12, 16) === 'IHDR') {
    size = [buf.readUInt32BE(16), buf.readUInt32BE(20)];
    mime = 'image/png';
  } else if (buf.length >= 10 && /^GIF8[79]a$/.test(buf.toString('ascii', 0, 6))) {
    size = [buf.readUInt16LE(6), buf.readUInt16LE(8)];
    mime = 'image/gif';
  } else if (buf.length >= 4 && buf.readUInt16BE(0) === 0xffd8) {
    size = jpegSize(buf);
    mime = 'image/jpeg';
  } else if (buf.length >= 25 && buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP') {
    mime = 'image/webp';
    const variant = buf.toString('ascii', 12, 16);
    if (variant === 'VP8X' && buf.length >= 30) {
      size = [1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3)];
    } else if (variant === 'VP8L' && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      size = [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
    } else if (variant === 'VP8 ' && buf.length >= 30 && buf.subarray(23, 26).equals(Buffer.from('9d012a', 'hex'))) {
      size = [buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff];
    }
  }
  return size?.[0] > 0 && size[1] > 0 ? { width: size[0], height: size[1], mime } : null;
}
