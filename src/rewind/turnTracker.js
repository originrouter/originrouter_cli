import { existsSync, readFileSync } from 'node:fs';

/**
 * Per-session turn bookkeeping for Turn Rewind.
 *
 * `turnIndex` is the 0-based ordinal of a user turn in the session's
 * transcript. It is the index `truncateConversationJsonl` walks: a rewind to
 * "before turn N" keeps every completed turn before N. `turnId` is the key
 * the file-history manifest stores its changes under; `messageId` is the
 * App-facing message id (the value behind `local-message-<id>`), which lets
 * the App match a user bubble to its rewind point without guessing.
 */
export function createRewindTurnTracker({ initialIndex = 0 } = {}) {
  let nextIndex = Math.max(0, Number.isInteger(initialIndex) ? initialIndex : 0);
  let current = null;

  return {
    beginTurn({ turnId = null, messageId = null } = {}) {
      const turnIndex = nextIndex;
      nextIndex += 1;
      const normalizedMessageId =
        typeof messageId === 'string' && messageId.trim() ? messageId.trim() : null;
      const normalizedTurnId =
        (typeof turnId === 'string' && turnId.trim())
        || normalizedMessageId
        || `turn_${turnIndex}`;
      current = {
        turnId: normalizedTurnId,
        turnIndex,
        messageId: normalizedMessageId,
        startedAt: Date.now(),
      };
      return current;
    },

    activeTurn() {
      return current;
    },

    assignMessageId(messageId) {
      const normalized = typeof messageId === 'string' && messageId.trim() ? messageId.trim() : null;
      if (!normalized || !current || current.messageId) return null;
      current.messageId = normalized;
      return normalized;
    },

    endTurn() {
      current = null;
    },

    updateTurnId(turnId) {
      const normalized = typeof turnId === 'string' ? turnId.trim() : '';
      if (normalized && current) current.turnId = normalized;
      return normalized || null;
    },

    currentTurnId() {
      if (current) return current.turnId;
      return `turn_${Math.max(0, nextIndex - 1)}`;
    },

    currentTurnIndex() {
      if (current) return current.turnIndex;
      return Math.max(0, nextIndex - 1);
    },

    currentMessageId() {
      return current ? current.messageId : null;
    },

    snapshot() {
      return current ? { ...current } : null;
    },

    reset({ initialIndex = 0 } = {}) {
      nextIndex = Math.max(0, Number.isInteger(initialIndex) ? initialIndex : 0);
      current = null;
    },
  };
}

/**
 * Count completed turns already present in a native transcript, so a resumed
 * session continues its turn indices where the transcript left off.
 */
export function countTranscriptTurns(engine, transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return 0;
  let raw;
  try {
    raw = readFileSync(transcriptPath, 'utf8');
  } catch {
    return 0;
  }
  const lines = raw.split('\n');
  let completed = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (engine === 'claude') {
      if (obj?.type === 'system' && obj?.subtype === 'turn_duration') completed += 1;
    } else if (engine === 'codex') {
      if (obj?.type === 'event_msg' && obj?.payload?.type === 'task_complete') completed += 1;
    }
  }
  return completed;
}
