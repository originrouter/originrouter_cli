import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function recordAgyConversation(home, id, parent = '', depth = 0) {
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, nesting_depth INTEGER)');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(id, parent, depth);
  } finally { db.close(); }
}
