import { readdirSync, realpathSync, lstatSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ATTACHMENT_PROMPT_LINE, ATTACHMENT_IMAGE_HINT } from './attachmentDelivery.js';
import { probeImageDimensions, sha256 } from './attachmentCrypto.js';
import {
  ATTACHMENT_ID, attachmentRefForClient, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, sanitizeAttachmentName,
} from './sessionAttachmentStore.js';

const mimeByExtension = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.xml': 'application/xml', '.pdf': 'application/pdf', '.log': 'text/plain',
  '.yaml': 'text/yaml', '.yml': 'text/yaml', '.zip': 'application/zip', '.js': 'text/javascript',
  '.py': 'text/x-python', '.ts': 'text/plain', '.html': 'text/html', '.css': 'text/css',
};
const workspaceAttachmentMime = path => mimeByExtension[extname(path).toLowerCase()];

function workspaceReferences(text) {
  const candidates = [];
  const expression = /(?:^|\s)(?:@(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s]+))|["']((?:[A-Z]:[\\/]|\/)[^"'\r\n]+)["']|((?:file:\/\/|[A-Z]:[\\/]|\/)(?:\\ |[^\s])+))/gim;
  for (const match of text.matchAll(expression)) {
    let value = match.slice(1).find(Boolean);
    if (!value) continue;
    value = value.replace(/\\ /g, ' ').replace(/[);,]$/, '');
    // A bare @word frequently mentions a person or a skill. Paths have a
    // separator or an extension, while a quoted @ reference is explicit.
    if (!match[1] && !match[2] && match[3] && !/[./\\]/.test(value)) continue;
    try { candidates.push(value.startsWith('file://') ? fileURLToPath(value) : value); } catch {}
    if (candidates.length >= 24) break;
  }
  return candidates;
}

export function attachmentDataUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('data:image/')) return null;
  const comma = value.indexOf(',');
  const mime = /^data:(image\/(?:png|jpeg|webp|gif));base64$/.exec(value.slice(0, comma))?.[1];
  return mime ? { mime, data: value.slice(comma + 1) } : null;
}

export function stripAttachmentPromptMarkers(text) {
  if (typeof text !== 'string' || !text.includes('[OriginRouter Attachment:')) return text;
  return text.replace(ATTACHMENT_PROMPT_LINE, '')
    .split('\n').filter(line => line !== ATTACHMENT_IMAGE_HINT).join('\n').trimEnd();
}

function inlineAttachmentName(block) {
  return block.name || (block.mime?.startsWith('image/') ? `image.${block.mime.slice(6)}`
    : block.mime === 'application/pdf' ? 'document.pdf' : 'attachment');
}

export function inspectTranscriptAttachmentSummary({ text = '', inline = [], paths = [] }) {
  const markers = [...String(text).matchAll(ATTACHMENT_PROMPT_LINE)].map(marker => sanitizeAttachmentName(marker[1]));
  const inlineNames = inline.map(raw => typeof raw === 'string' ? attachmentDataUrl(raw) : raw)
    .filter(block => typeof block?.data === 'string' && block.data.length)
    .map(block => sanitizeAttachmentName(inlineAttachmentName(block)));
  const referenced = new Set([...paths.filter(path => isAbsolute(String(path))),
    ...workspaceReferences(stripAttachmentPromptMarkers(String(text)))]);
  const names = [...markers, ...inlineNames, ...[...referenced].map(sanitizeAttachmentName)];
  return { count: Math.min(names.length, MAX_ATTACHMENTS), firstName: names[0] ?? null };
}

export function historyAttachmentResolver(items, sources, { context, local, mode = 'page', outline, body }) {
  const resolved = new Map();
  const nativeEntries = new Map();
  const stagedPaths = new Map();
  function resolve(item) {
    const id = item.messageId;
    const source = sources.get(id);
    if (!source || !context || mode === 'metadata_only' || outline || body) return item;
    if (resolved.has(id)) return resolved.get(id);
    const nativeDir = source.nativeDir;
    if (nativeDir && !nativeEntries.has(nativeDir)) nativeEntries.set(nativeDir, readAgyNativeEntries(nativeDir));
    const attachments = collectTranscriptAttachments({
      ...source, context, local, messageId: id,
      stagedPaths,
      nativeFiles: nativeDir ? agyNativeAttachmentPaths(nativeDir, source.nativeText, item.createdAt, nativeEntries.get(nativeDir)) : [],
    });
    const value = attachments.length ? { ...item, attachments } : item;
    resolved.set(id, value);
    return value;
  }
  if (mode === 'all' && context) for (const item of items) resolve(item);
  return {
    resolve,
    outline: outline ? {
      ...outline,
      attachmentSummary: item => {
        const source = sources.get(item.messageId);
        return source ? inspectTranscriptAttachmentSummary(source) : null;
      },
    } : outline,
  };
}

export function collectTranscriptAttachments({
  context, text = '', inline = [], paths = [], messageId, local = false, nativeDir, nativeFiles = [], stagedPaths,
}) {
  if (!context?.store || !messageId) return [];
  const { store, conversationKey, cwd } = context;
  const refs = [];
  const seen = new Set();
  const add = item => {
    if (!item || seen.has(item.ref.sha256) || refs.length >= MAX_ATTACHMENTS) return false;
    seen.add(item.ref.sha256);
    refs.push(attachmentRefForClient(item, { local }));
    return true;
  };
  for (const marker of String(text).matchAll(ATTACHMENT_PROMPT_LINE)) {
    const path = marker[4];
    const leaf = path.split(/[\\/]/).at(-1);
    const suffix = `_${marker[1]}`;
    if (!leaf.endsWith(suffix)) continue;
    const id = leaf.slice(0, -suffix.length);
    if (!ATTACHMENT_ID.test(id)) continue;
    try {
      const item = store.getAttachment(conversationKey, id);
      if (item?.localPath === path) add(item);
    } catch {}
  }
  const stagePath = (filePath, trustedNativeDir) => {
    if (typeof filePath !== 'string') return;
    const key = stagedPaths && `${trustedNativeDir || ''}\0${resolvePath(cwd || '.', filePath)}`;
    if (stagedPaths?.has(key)) {
      add(stagedPaths.get(key));
      return;
    }
    try {
      const item = store.registerLocalFile({
        conversationKey, cwd, filePath, source: 'tui', messageId, trustedNativeDir, skipHashes: seen,
        resolveMime: workspaceAttachmentMime,
      });
      if (item) stagedPaths?.set(key, item);
      add(item);
    } catch {}
  };
  for (const path of paths.slice(0, MAX_ATTACHMENTS)) if (isAbsolute(String(path))) stagePath(path);
  for (const raw of inline.slice(0, MAX_ATTACHMENTS)) {
    if (refs.length >= MAX_ATTACHMENTS) break;
    const block = typeof raw === 'string' ? attachmentDataUrl(raw) : raw;
    if (!block?.data || typeof block.data !== 'string' || block.data.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4) continue;
    try {
      const buffer = Buffer.from(block.data, 'base64');
      if (!buffer.length || buffer.toString('base64') !== block.data || (block.mime?.startsWith('image/') && !probeImageDimensions(buffer))) continue;
      const hash = sha256(buffer);
      if (seen.has(hash)) continue;
      add(store.stageBuffer({
        conversationKey, source: 'tui', messageId, buffer, mime: block.mime,
        name: inlineAttachmentName(block),
        attachmentId: `att_${sha256(`${messageId}\0${hash}`).slice(0, 32)}`,
      }));
    } catch {}
  }
  for (const path of workspaceReferences(stripAttachmentPromptMarkers(String(text)))) {
    if (refs.length >= MAX_ATTACHMENTS) break;
    stagePath(path);
  }
  if (nativeDir) {
    for (const path of nativeFiles.slice(0, MAX_ATTACHMENTS)) stagePath(path, nativeDir);
  }
  return refs;
}

export function readAgyNativeEntries(nativeDir) {
  if (!nativeDir) return [];
  try {
    if (!lstatSync(nativeDir).isDirectory() || dirname(realpathSync(nativeDir)) !== realpathSync(dirname(nativeDir))) return [];
    return readdirSync(nativeDir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  } catch { return []; }
}

export function agyNativeAttachmentPaths(nativeDir, text, createdAt, entries = readAgyNativeEntries(nativeDir)) {
  const timestamp = Date.parse(createdAt || '');
  return entries.filter(entry => String(text).includes(entry.name) || (Number.isFinite(timestamp)
      && Math.abs(timestamp - Number(/(?:^|_)(\d{13})(?:\D|$)/.exec(entry.name)?.[1])) <= 30000))
    .slice(0, MAX_ATTACHMENTS).map(entry => join(entry.parentPath, entry.name));
}
