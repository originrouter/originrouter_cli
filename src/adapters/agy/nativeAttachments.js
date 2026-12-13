import { readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { buildPtyPromptText } from '../../attachments/attachmentDelivery.js';

function imageReference(path) {
  return `User attached an image at ${JSON.stringify(path)}. Inspect this image using your native file-reading tool when relevant.`;
}

export function migrateAgyQueuedAttachment(entry, { store, conversationKey, stateDir }) {
  const parent = realpathSync(join(stateDir, 'agy-attachments'));
  const root = realpathSync(entry.attachmentRoot);
  const session = dirname(root);
  if (dirname(session) !== parent || !basename(session).startsWith('session-') ||
      !basename(root).startsWith('agy-attachment-')) throw new Error('invalid_attachment_root');
  const files = readdirSync(root, { withFileTypes: true });
  if (!files.length || files.length > 8 || files.some(file => !file.isFile() || !/^image-\d+\.(png|jpg)$/.test(file.name))) {
    throw new Error('invalid_attachment_root');
  }
  let text = entry.text;
  const staged = files.map(({ name }) => {
    const reference = imageReference(join(entry.attachmentRoot, name));
    if (!text.includes(reference)) throw new Error('invalid_attachment_reference');
    text = text.replace(reference, '');
    const item = store.registerLocalFile({
      conversationKey, filePath: join(root, name), trustedNativeDir: root, source: 'app', messageId: entry.id,
    });
    if (!item) throw new Error('invalid_attachment_reference');
    return item;
  });
  const { attachmentRoot, ...rest } = entry;
  return { ...rest, text: buildPtyPromptText(text.trimEnd(), staged) };
}
