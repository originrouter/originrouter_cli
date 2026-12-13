import { readFileSync } from 'node:fs';
import { agyPromptContent } from '../adapters/agy/acpContent.js';
import { probeImageDimensions, sha256 } from './attachmentCrypto.js';
import { attachmentRefForClient, sanitizeAttachmentName, MAX_ATTACHMENTS } from './sessionAttachmentStore.js';
import { materializeIncomingAttachments } from './ossAttachmentTransfer.js';

export const ATTACHMENT_IMAGE_HINT = 'Please inspect the attached local file(s) using your file-reading tool when relevant.';
export const ATTACHMENT_PROMPT_LINE = /^\[OriginRouter Attachment: ([^|\r\n]+) \| ([^|\r\n]+) \| ([^|\r\n]+) \| (.+)\]$/gm;

function humanSize(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${Number((size / (1024 * 1024)).toFixed(1))} MB`;
}

export function formatAttachmentPromptLines(stagedAttachments, { includeImageHint = false } = {}) {
  const lines = stagedAttachments.map(({ localPath, ref }) => {
    // JSON-encode paths with control characters so no literal PTY control
    // sequence or extra line can be produced by a configured state directory.
    const path = /[\u0000-\u001f\u007f-\u009f]/u.test(localPath)
      ? JSON.stringify(localPath).replace(/[\u007f-\u009f]/gu, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
      : localPath;
    return `[OriginRouter Attachment: ${ref.name} | ${ref.mime} | ${humanSize(ref.size)} | ${path}]`;
  });
  if (includeImageHint && stagedAttachments.some(item => item.ref.kind === 'image')) lines.push(ATTACHMENT_IMAGE_HINT);
  return lines.join('\n');
}

function promptText(message, staged, options) {
  return [message, formatAttachmentPromptLines(staged, options)].filter(Boolean).join('\n\n');
}

export function buildPtyPromptText(message, staged) {
  return promptText(message, staged, { includeImageHint: true });
}

export function buildClaudeSdkUserContent(message, staged) {
  const blocks = [{ type: 'text', text: promptText(message, staged) }];
  for (const item of staged) {
    if (item.ref.kind === 'image' && item.ref.size <= 5_000_000 && /^image\/(png|jpeg|gif|webp)$/.test(item.ref.mime)) {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: item.ref.mime, data: readFileSync(item.localPath).toString('base64') } });
    }
  }
  return blocks;
}

export function buildCodexAppServerInputs(message, staged) {
  return [
    { type: 'text', text: promptText(message, staged), text_elements: [] },
    ...staged.filter(item => item.ref.kind === 'image').map(({ localPath }) => ({ type: 'localImage', path: localPath })),
  ];
}

export function buildAgyAcpPromptBlocks(message, staged, capabilities = {}) {
  return [
    { type: 'text', text: promptText(message, staged) },
    ...staged.filter(({ ref }) => capabilities.image === true && ref.kind === 'image' && ref.size <= 5_000_000)
      .map(({ ref, localPath }) => ({ type: 'image', mimeType: ref.mime, data: readFileSync(localPath).toString('base64') })),
  ];
}

export async function stageMessageAttachments(message, payload, { store, conversationKey, serverClient }) {
  const messageId = payload.messageId || payload.commandId;
  const staged = await materializeIncomingAttachments({
    attachments: payload.attachments, store, conversationKey, serverClient, messageId,
  });
  if (payload.content == null) return staged;
  const blocks = agyPromptContent('', payload.content, { image: true, embeddedContext: true });
  if (!blocks || staged.length + blocks.length > MAX_ATTACHMENTS) throw new Error('invalid_attachments');
  for (const [index, block] of blocks.entries()) {
    const image = block.type === 'image';
    const bytes = image ? Buffer.from(block.data, 'base64') : Buffer.from(block.resource.text);
    if (image && (bytes.toString('base64') !== block.data || !probeImageDimensions(bytes))) throw new Error('invalid_attachments');
    const name = image ? `image-${index + 1}.${block.mimeType.slice(6)}` : sanitizeAttachmentName(block.resource.uri.slice('originrouter-attachment:'.length));
    staged.push(store.stageBuffer({
      conversationKey, source: 'app', messageId, name,
      mime: image ? block.mimeType : 'text/plain', buffer: bytes,
      ...(messageId ? { attachmentId: `att_${sha256(`${messageId}\0${index}\0${sha256(bytes)}`).slice(0, 32)}` } : {}),
    }));
  }
  return staged;
}

export function stagedClientRefs(staged) {
  return staged.length ? { attachments: staged.map(item => attachmentRefForClient(item)) } : {};
}
