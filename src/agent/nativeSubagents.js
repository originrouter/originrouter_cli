import { historyBodyChunk, projectHistoryItem, historyItemsBytes } from './historyBody.js';
// A subagent view is scoped to the registered run. No caller-supplied path or
// provider session ID is ever used to open native history.
import { existsSync, readdirSync, readFileSync, lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { agyTranscriptPath, readAgyConversationHistory } from '../adapters/agy/history.js';
import { readCodexConversationHistory } from '../adapters/codex/jsonlScanner.js';
import {
  claudeTranscriptPathForSession,
  readClaudeConversationHistory,
} from '../runtime/claudeConversationHistory.js';

const safeId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,191}$/.test(id);
const pageSize = 40;
const maxPageBytes = 96 * 1024;
const submitted = new WeakMap();
const probes = new WeakMap();
const wrapperDeliveries = new WeakMap();

function withDb(path, read, missing) {
  if (!existsSync(path)) return missing;
  const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 100 });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function claudeChildren(session) {
  const root = session.nativeSessionId;
  const transcript = session.transcriptPath || claudeTranscriptPathForSession(session.cwd, root);
  if (!transcript || basename(transcript) !== root + '.jsonl') return [];
  const dir = join(dirname(transcript), root, 'subagents');
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const id = /^agent-([a-zA-Z0-9_-]+)\.jsonl$/.exec(entry.name)?.[1];
    if (!entry.isFile() || !safeId(id)) return [];
    let meta;
    try {
      meta = JSON.parse(readFileSync(join(dir, 'agent-' + id + '.meta.json'), 'utf8'));
    } catch {}
    return [
      {
        id,
        parentId: safeId(meta?.parentAgentId) ? meta.parentAgentId : root,
        name: meta?.description || meta?.agentType || id,
        path: join(dir, entry.name),
      },
    ];
  });
}

function descendants(db, rowsFor, root) {
  const statement = db.prepare(rowsFor);
  const pending = [root],
    seen = new Set(pending),
    agents = [];
  for (let index = 0; index < pending.length; index++) {
    for (const row of statement.all(pending[index])) {
      if (!safeId(row.id) || seen.has(row.id)) continue;
      seen.add(row.id);
      agents.push({ ...row, parentId: pending[index] });
      pending.push(row.id);
    }
  }
  return agents;
}

function childRows(session, home, codexHome) {
  const root = session.nativeSessionId;
  if (!safeId(root)) return [];
  if (session.agent === 'claude') return claudeChildren(session);
  if (session.agent === 'agy') {
    return withDb(
      join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'),
      (db) =>
        descendants(
          db,
          `SELECT conversation_id AS id, COALESCE(NULLIF(title,''),agent_name) AS name,
            status AS nativeStatus FROM conversation_summaries
            WHERE parent_conversation_id=? ORDER BY conversation_id`,
          root,
        ),
      [],
    );
  }
  if (session.agent === 'codex') {
    return withDb(
      join(codexHome, 'state_5.sqlite'),
      (db) => {
        const columns = db.pragma('table_info(threads)').map((c) => c.name);
        const historyMode = columns.includes('history_mode') ? 't.history_mode' : "'legacy'";
        const nickname = columns.includes('agent_nickname') ? 't.agent_nickname' : 'NULL';
        return descendants(
          db,
          `SELECT t.id, ${nickname} AS name, t.rollout_path AS path, ${historyMode} AS historyMode,
        e.status FROM thread_spawn_edges e JOIN threads t ON t.id=e.child_thread_id
        WHERE e.parent_thread_id=? ORDER BY t.created_at, t.id`,
          root,
        );
      },
      [],
    );
  }
  return [];
}

// Render visible conversation content only. Internal prompts, raw tool
// arguments, hidden reasoning and provider metadata do not belong in this view.
function messageRows(items) {
  return items.flatMap((item) => {
    let text = item.text;
    if (item.role === 'event') {
      if (item.event?.type !== 'agent.tool_call.start') return [];
      text = item.event.tool;
    } else if (!['assistant', 'user'].includes(item.role)) return [];
    return text ? [{ id: String(item.messageId || item.id), role: item.role, text,
      ...(item.bodyRef ? { bodyRef: item.bodyRef } : {}), ...(item.sourceIncomplete ? { sourceIncomplete: true } : {}) }] : [];
  });
}

function codexPage(path, id, cursor, request, budget) {
  if (!existsSync(path)) throw new Error('Codex paginated history is unavailable');
  return withDb(path, (db) => {
    const byMessage = request.historyVersion === 2 && request.body;
    const rows = db
      .prepare(
        `SELECT turn_id, item_id, item_type, rollout_ordinal,
      CASE item_type WHEN 'userMessage' THEN json_extract(item_json,'$.content')
        WHEN 'agentMessage' THEN json_extract(item_json,'$.text')
        ELSE COALESCE(json_extract(item_json,'$.tool'),item_type) END AS content,
      json_extract(item_json,'$.status') AS status
      FROM thread_items WHERE thread_id=? AND rollout_ordinal < ? AND item_type IN
      ('userMessage','agentMessage','commandExecution','fileChange','mcpToolCall','webSearch','collabAgentToolCall')
      ${byMessage ? "AND turn_id || ':' || item_id = ?" : ''}
      ORDER BY rollout_ordinal DESC`,
      )
      .iterate(id, cursor ?? Number.MAX_SAFE_INTEGER, ...(byMessage ? [request.body.messageId] : []));
    const messages = [];
    let bytes = 0,
      lastOrdinal = null;
    for (const row of rows) {
      const role =
        row.item_type === 'userMessage' ? 'user' : row.item_type === 'agentMessage' ? 'assistant' : 'event';
      const content =
        role === 'user'
          ? JSON.parse(row.content || '[]')
              .filter((p) => p.type === 'text')
              .map((p) => p.text)
              .join('\n')
          : role === 'event'
            ? [row.content, row.status].filter(Boolean).join(' · ')
            : row.content;
      if (!content) continue;
      // Same single-message budget as the native JSONL history readers.
      let text = content;
      if ((request.historyVersion !== 2 || role === 'event') && Buffer.byteLength(content) > 65536) {
        // Buffer.write stops before a partial UTF-8 code point.
        const prefix = Buffer.allocUnsafe(65536 - Buffer.byteLength('…'));
        const length = prefix.write(content);
        text = prefix.toString('utf8', 0, length) + '…';
      }
      let message = { id: row.turn_id + ':' + row.item_id, role, text };
      if (request.historyVersion === 2 && request.body) return historyBodyChunk(message, request.body);
      if (request.historyVersion === 2) message = projectHistoryItem(message, budget);
      const size = Buffer.byteLength(JSON.stringify(message)) + 1;
      if (messages.length && (messages.length >= pageSize || bytes + size > (request.historyVersion === 2 ? budget : maxPageBytes))) {
        return { messages: messages.reverse(), nextCursor: String(lastOrdinal) };
      }
      bytes += size;
      lastOrdinal = row.rollout_ordinal;
      messages.push(message);
    }
    if (request.body) throw new Error('History body unavailable');
    return { messages: messages.reverse(), nextCursor: null };
  });
}

export function nativeSubagentPage(
  registry,
  request,
  { home = homedir(), codexHome = process.env.CODEX_HOME || join(home, '.codex') } = {},
) {
  const session = registry.require(request.sessionId);
  if (session.sessionKind === 'collaboration') throw new Error('Not an interactive Agent session');
  const children = childRows(session, home, codexHome);
  const agents = children.map((c) => ({
    id: c.id,
    name: String(c.name || c.id).slice(0, 120),
    parentId: c.parentId || session.nativeSessionId,
    ...(c.nativeStatus === 'CASCADE_RUN_STATUS_IDLE' ? { status: 'idle' } : {}),
    canSend:
      session.supportsSubagentInput === true &&
      session.attached !== false &&
      session.status === 'running' &&
      c.status === 'open',
  }));
  if (!request.childId) return { agents };
  const child = children.find((c) => c.id === request.childId);
  if (!child) throw new Error('Subagent does not belong to this session');
  const cursor = request.before == null || request.before === '' ? undefined : Number(request.before);
  if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0))
    throw new Error('Invalid history cursor');
  // Discovery has its own read. A very large directory need not travel
  // with every selected child's page; its own status still travels with it.
  const largeDirectory = request.historyVersion === 2 &&
    Buffer.byteLength(JSON.stringify(agents)) > historyItemsBytes / 4;
  const directory = largeDirectory
    ? { agents: agents.filter(agent => agent.id === child.id), partialDirectory: true }
    : { agents };
  const budget = historyItemsBytes - Buffer.byteLength(JSON.stringify(directory));
  if (child.historyMode === 'paginated') {
    const page = codexPage(join(codexHome, 'thread_history_1.sqlite'), child.id, cursor, request, budget);
    return page.bodyChunk ? page : { ...directory, ...page };
  }
  const reader =
    session.agent === 'agy'
      ? readAgyConversationHistory
      : session.agent === 'claude'
        ? readClaudeConversationHistory
        : readCodexConversationHistory;
  const path = session.agent === 'agy' ? agyTranscriptPath(child.id, home) : child.path;
  let before = cursor;
  // A page can consist entirely of usage and private reasoning. Walk past
  // those records so a poll cannot replace a visible conversation with a blank page.
  for (;;) {
    const page = reader(path, { beforeCursor: before, limit: pageSize, historyVersion: request.historyVersion, historyBudget: budget, body: request.body });
    if (request.body && request.historyVersion === 2) {
      if (!page.bodyChunk) throw new Error("History body unavailable");
      return page;
    }
    const messages = messageRows(page.messages);
    if (messages.length || !page.nextCursor) return { ...directory, messages, nextCursor: page.nextCursor };
    before = page.nextCursor;
  }
}

function askWrapper(registry, sessionId, command, timeoutMs) {
  const commandId = randomUUID();
  return new Promise((resolve, reject) => {
    const unsubscribe = registry.subscribe((notification) => {
      if (
        notification.type !== 'subagent-result' ||
        notification.sessionId !== sessionId ||
        notification.payload.type !== command.type + '.result' ||
        notification.payload.commandId !== commandId
      )
        return;
      clearTimeout(timer);
      unsubscribe();
      resolve(notification.payload);
    });
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error('Delivery unconfirmed. Check the child conversation before retrying.'));
    }, timeoutMs);
    try {
      registry.enqueueCommand(sessionId, { ...command, commandId, expiresAt: Date.now() + timeoutMs - 500 });
    } catch (error) {
      clearTimeout(timer);
      unsubscribe();
      reject(error);
    }
  });
}

// An open spawn edge can outlive a loaded thread. Check the owner connection
// before showing a composer. A failed status check still leaves history readable.
async function livePage(registry, request) {
  const page = nativeSubagentPage(registry, request);
  const session = registry.require(request.sessionId);
  if (page.bodyChunk) return page;
  const selected = page.agents.find((c) => c.id === request.childId && c.canSend);
  for (const child of page.agents) child.canSend = false;
  if (selected) {
    let probe = probes.get(session);
    if (
      !probe ||
      probe.childId !== selected.id ||
      probe.ownerId !== session.nativeSessionId ||
      probe.until < Date.now()
    ) {
      const command = {
        type: 'agent.subagent.inspect',
        ownerId: session.nativeSessionId,
        childId: selected.id,
      };
      probe = {
        ...command,
        until: Date.now() + 5500,
        result: askWrapper(registry, request.sessionId, command, 3500).catch(() => ({})),
      };
      probes.set(session, probe);
    }
    const result = await probe.result;
    const current = registry.require(request.sessionId);
    if (current.nativeSessionId !== probe.ownerId) throw new Error('Parent session changed');
    if (current !== session || current.attached === false || current.status !== 'running') return page;
    selected.canSend = result.writable === true;
    selected.status = result.status || null;
  }
  return page;
}

export async function nativeSubagentOperation(registry, request) {
  if (request.operation === 'read') return livePage(registry, request);
  if (request.operation !== 'send' || !safeId(request.messageId)) throw new Error('Invalid subagent request');
  const session = registry.require(request.sessionId);
  if (
    !safeId(request.childId) ||
    session.agent !== 'codex' ||
    session.sessionKind === 'collaboration' ||
    typeof request.message !== 'string' ||
    !request.message.trim() ||
    request.message.length > 16000
  ) {
    throw new Error('Targeted subagent input is unavailable');
  }
  let receipts = submitted.get(session);
  if (!receipts) {
    receipts = new Map();
    submitted.set(session, receipts);
  }
  const previous = receipts.get(request.messageId);
  if (previous) {
    if (
      previous.ownerId !== session.nativeSessionId ||
      previous.childId !== request.childId ||
      previous.message !== request.message
    )
      throw new Error('Conflicting message ID');
    // A verified receipt remains true after the run ends. No new command
    // is enqueued when a reconnecting App asks for that same receipt.
    if (previous.delivery) return previous.delivery;
  }
  registry.requireActive(request.sessionId);
  if (!session.supportsSubagentInput || session.attached === false)
    throw new Error('Targeted subagent input is unavailable');
  const agents = nativeSubagentPage(registry, { sessionId: request.sessionId }).agents;
  if (!agents.some((c) => c.id === request.childId && c.canSend)) throw new Error('Subagent is not writable');
  const entry = previous || {
    ownerId: session.nativeSessionId,
    childId: request.childId,
    message: request.message,
  };
  const delivery = askWrapper(
    registry,
    request.sessionId,
    {
      type: 'agent.subagent.input',
      ownerId: session.nativeSessionId,
      childId: request.childId,
      message: request.message,
      messageId: request.messageId,
      receiptOnly: Boolean(previous),
    },
    14000,
  ).then((receipt) => {
    if (receipt.accepted === true) return { accepted: true };
    if (!receipt.uncertain && receipts.get(request.messageId) === entry) receipts.delete(request.messageId);
    throw new Error(
      receipt.uncertain
        ? 'Delivery unconfirmed. Check the child conversation before retrying.'
        : 'The native agent declined this follow-up',
    );
  });
  // A timed-out command may already have reached Codex. Reconcile by asking
  // for the writer's receipt; a retry of this ID must never create another turn.
  delivery.catch(() => {
    entry.delivery = null;
  });
  entry.delivery = delivery;
  if (!previous && receipts.size >= 256) receipts.delete(receipts.keys().next().value);
  receipts.set(request.messageId, entry);
  return delivery;
}

async function ownedThread(rpc, owner, payload) {
  if (
    !safeId(owner) ||
    owner !== payload.ownerId ||
    !safeId(payload.childId) ||
    payload.childId === owner ||
    !(payload.expiresAt > Date.now())
  )
    return null;
  const { thread } = await rpc('thread/read', { threadId: payload.childId });
  if (!thread || thread.id !== payload.childId || !thread.parentThreadId) return null;
  let parent = thread.parentThreadId;
  const seen = new Set([thread.id]);
  while (parent !== owner) {
    if (!safeId(parent) || seen.has(parent) || payload.expiresAt <= Date.now()) return null;
    seen.add(parent);
    const reply = await rpc('thread/read', { threadId: parent });
    if (reply.thread?.id !== parent) return null;
    parent = reply.thread.parentThreadId;
  }
  if (payload.expiresAt <= Date.now()) return null;
  return thread;
}

// Execute on the existing app-server connection. Never resume a second writer
// or retry a stale steer as a new turn.
export async function sendCodexSubagentInput(rpc, owner, payload) {
  if (typeof payload.message !== 'string' || !payload.message.trim() || payload.message.length > 16000)
    return false;
  const thread = await ownedThread(rpc, owner, payload);
  if (!thread) return false;
  const params = { threadId: thread.id, input: [{ type: 'text', text: payload.message, text_elements: [] }] };
  if (thread.status?.type === 'active') {
    if (thread.status.activeFlags?.length) return false;
    const turns = await rpc('thread/turns/list', {
      threadId: thread.id,
      limit: 1,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
    });
    const active = turns.data?.[0];
    if (active?.status !== 'inProgress' || !active.id || payload.expiresAt <= Date.now()) return false;
    const reply = await rpc('turn/steer', { ...params, expectedTurnId: active.id });
    if (reply?.turnId !== active.id) throw new Error('Native steer receipt is unconfirmed');
    return true;
  } else if (thread.status?.type === 'idle') {
    // Inherit this specific child's sandbox, model and approvals.
    const reply = await rpc('turn/start', params);
    if (!reply?.turn?.id) throw new Error('Native turn receipt is unconfirmed');
    return true;
  }
  return false;
}

// Send the receipt only to the daemon that enqueued this command.
export async function handleCodexSubagentInput(request, currentOwner, payload, bridge) {
  if (!bridge) return false;
  const owner = currentOwner();
  let writeAttempted = false;
  const rpc = (method, params) => {
    if (currentOwner() !== owner) throw new Error('The parent session changed');
    if (method === 'turn/start' || method === 'turn/steer') writeAttempted = true;
    return request(method, params);
  };
  if (payload.type === 'agent.subagent.inspect') {
    let status = null,
      writable = false;
    try {
      const thread = await ownedThread(rpc, owner, payload);
      if (thread && currentOwner() === owner) {
        status = thread.status?.type;
        const flags = thread.status?.activeFlags || [];
        writable = status === 'idle' || (status === 'active' && flags.length === 0);
        if (flags.length) status = flags[0];
      }
    } catch {
      /* History stays readable if the native thread has unloaded. */
    }
    await bridge?.sendEvent({
      type: 'agent.subagent.inspect.result',
      commandId: payload.commandId,
      writable,
      status,
    });
    return true;
  }
  // A daemon restart can lose its receipt after a native write. The writer
  // itself survives that reconnect and can acknowledge the same App message.
  let deliveries = wrapperDeliveries.get(bridge);
  if (!deliveries) {
    deliveries = new Map();
    wrapperDeliveries.set(bridge, deliveries);
  }
  const key = JSON.stringify([owner, payload.childId, payload.messageId]);
  let previous = deliveries.get(key);
  let accepted = false,
    uncertain = false;
  if (
    payload.ownerId === owner &&
    safeId(payload.messageId) &&
    (!previous || previous.message === payload.message)
  ) {
    if (!previous && !payload.receiptOnly) {
      const result = sendCodexSubagentInput(rpc, owner, payload).then(
        (accepted) => ({ accepted, uncertain: false }),
        () => ({ accepted: false, uncertain: writeAttempted }),
      );
      previous = { result, message: payload.message };
      if (deliveries.size >= 256) deliveries.delete(deliveries.keys().next().value);
      deliveries.set(key, previous);
    }
    if (previous) {
      ({ accepted, uncertain } = await previous.result);
      if (!accepted && !uncertain) deliveries.delete(key);
    } else {
      uncertain = true;
    }
  }
  await bridge?.sendEvent({
    type: 'agent.subagent.input.result',
    commandId: payload.commandId,
    accepted,
    uncertain,
  });
  return accepted;
}
