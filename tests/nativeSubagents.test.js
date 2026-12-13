import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import {
  nativeSubagentPage,
  nativeSubagentOperation,
  sendCodexSubagentInput,
  handleCodexSubagentInput,
} from '../src/agent/nativeSubagents.js';
import { ExternalAgentRegistry } from '../src/local/externalAgentRegistry.js';
import { ExternalAgentRelayRouter } from '../src/daemon/externalAgentRelayRouter.js';
import { createRelayDispatch } from '../src/daemon/relayDispatch.js';
import { agyTranscriptPath } from '../src/adapters/agy/history.js';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'native-children-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function file(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}
function registry(agent, props = {}) {
  const reg = new ExternalAgentRegistry();
  reg.register({ sessionId: 'registered', nativeSessionId: 'parent', agent, ...props });
  return reg;
}
const parent = { sessionId: 'registered', operation: 'read' };

test('Claude directory preserves nested children and only exposes visible messages', (t) => {
  const dir = temp(t);
  const children = join(dir, 'parent', 'subagents');
  file(
    join(children, 'agent-child.jsonl'),
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'hidden' },
          { type: 'text', text: 'visible' },
        ],
      },
    }),
  );
  file(join(children, 'agent-grandchild.jsonl'), '');
  file(join(children, 'agent-grandchild.meta.json'), JSON.stringify({ parentAgentId: 'child' }));
  const reg = registry('claude', { transcriptPath: join(dir, 'parent.jsonl') });
  const page = nativeSubagentPage(reg, { ...parent, childId: 'child' });
  assert.deepEqual(
    page.messages.map((m) => m.text),
    ['visible'],
  );
  assert.equal(page.agents.find((a) => a.id === 'grandchild').parentId, 'child');
  assert.ok(page.agents.every((a) => !a.canSend));
  assert.throws(() => nativeSubagentPage(reg, { ...parent, childId: '../elsewhere' }), /belong/);
});

test('AGY descendants are scoped by native IDs even when names match', (t) => {
  const home = temp(t);
  const path = join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, agent_name TEXT, parent_conversation_id TEXT, status TEXT);
    INSERT INTO conversation_summaries VALUES ('a','','research','parent',''),('b','','research','a','CASCADE_RUN_STATUS_IDLE'),('other','','research','unrelated','');`);
  db.close();
  file(
    agyTranscriptPath('b', home),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      content: 'update',
      status: 'DONE',
      thinking: 'private',
    }),
  );
  const page = nativeSubagentPage(registry('agy'), { ...parent, childId: 'b' }, { home });
  assert.deepEqual(
    page.agents.map((a) => [a.id, a.parentId, a.canSend]),
    [
      ['a', 'parent', false],
      ['b', 'a', false],
    ],
  );
  assert.deepEqual(
    page.messages.map((m) => m.text),
    ['update'],
  );
});

test('Codex paginated history, delivery receipts, and both routes share the same scope', async (t) => {
  const dir = temp(t);
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
  });
  const db = new Database(join(dir, 'state_5.sqlite'));
  db.exec(`CREATE TABLE threads(id,agent_nickname,rollout_path,history_mode,created_at);
    CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id,status);
    INSERT INTO threads VALUES ('child','Worker',NULL,'paginated',1);
    INSERT INTO thread_spawn_edges VALUES ('parent','child','open');`);
  db.close();
  const history = new Database(join(dir, 'thread_history_1.sqlite'));
  history.exec('CREATE TABLE thread_items(thread_id,turn_id,item_id,item_type,item_json,rollout_ordinal)');
  const put = history.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?,?)');
  for (let i = 1; i <= 50; i++)
    put.run('child', 't', 'i' + i, 'agentMessage', JSON.stringify({ text: 'message ' + i }), i);
  put.run('child', 't', 'secret', 'reasoning', JSON.stringify({ text: 'hidden' }), 51);
  // Non-text input and empty assistant records are real native items. They
  // may occupy an entire SQL page while a previous page still contains text.
  for (let i = 52; i < 105; i++)
    put.run(
      'child',
      't',
      'i' + i,
      'userMessage',
      JSON.stringify({ content: [{ type: 'image', url: 'fixture:' }] }),
      i,
    );
  put.run('child', 't', 'long', 'agentMessage', JSON.stringify({ text: '😀'.repeat(18000) }), 105);
  const longPage = nativeSubagentPage(registry('codex'), { ...parent, childId: 'child' });
  assert.ok(longPage.messages.at(-1).text.endsWith('…'));
  assert.ok(!longPage.messages.at(-1).text.includes('�'));
  const v2 = { ...parent, childId: 'child', historyVersion: 2 };
  assert.equal(nativeSubagentPage(registry('codex'), v2).messages.at(-1).text, '😀'.repeat(18000));
  const bodyText = '😀'.repeat(36000);
  history.prepare('UPDATE thread_items SET item_json=? WHERE rollout_ordinal=105').run(JSON.stringify({ text: bodyText }));
  const { bodyRef } = nativeSubagentPage(registry('codex'), v2).messages.at(-1);
  const body = { ...bodyRef, offset: 0 };
  const { bodyChunk } = nativeSubagentPage(registry('codex'), { ...v2, body });
  assert.equal(bodyChunk.byteLength, Buffer.byteLength(bodyText));
  assert.equal(bodyChunk.sha256, bodyRef.sha256);
  assert.throws(() => nativeSubagentPage(registry('codex'), { ...v2, childId: 'other', body }), /belong/);
  assert.throws(() => nativeSubagentPage(registry('codex'), { ...v2, body: { ...body, messageId: 't:secret' } }), /unavailable/);
  history.prepare('DELETE FROM thread_items WHERE rollout_ordinal=105').run();
  history.close();
  const reg = registry('codex', { supportsSubagentInput: true });
  const page = nativeSubagentPage(reg, { ...parent, childId: 'child' });
  assert.equal(page.agents[0].canSend, true);
  assert.equal(page.messages.length, 40);
  assert.equal(page.messages.at(-1).text, 'message 50');
  assert.equal(
    nativeSubagentPage(reg, { ...parent, childId: 'child', before: page.nextCursor }).messages.length,
    10,
  );

  const sent = [];
  const router = new ExternalAgentRelayRouter({
    registry: reg,
    relayClient: { send: async (type, p) => sent.push({ type, ...p }) },
  });
  const dispatch = createRelayDispatch({
    externalAgentRelayRouter: router,
    collaborationRuntime: { handleRelayEvent: async () => false },
    sessionManager: { handleEvent: assert.fail },
  });
  const send = { ...parent, operation: 'send', childId: 'child', message: 'hello', messageId: 'msg1' };
  const direct = nativeSubagentOperation(reg, send);
  const bridged = dispatch({
    ...send,
    type: 'agent.subagents.request',
    requestId: 'r1',
    __originrouterSourceDeviceId: 'phone',
  });
  const commands = reg.commandsAfter('registered').commands;
  assert.equal(commands.length, 1);
  assert.equal(commands[0].ownerId, 'parent');
  reg.appendEvent('registered', {
    type: 'agent.subagent.input.result',
    commandId: commands[0].commandId,
    accepted: true,
  });
  assert.deepEqual(await direct, { accepted: true });
  await bridged;
  assert.deepEqual(sent, [
    { type: 'agent.subagents.result', targetDeviceId: 'phone', requestId: 'r1', accepted: true },
  ]);
  assert.deepEqual(reg.eventsAfter(0).events, []);
  await assert.rejects(nativeSubagentOperation(reg, { ...send, childId: 'other' }), /Conflicting/);
  await assert.rejects(
    nativeSubagentOperation(reg, { ...send, childId: 'other', messageId: 'fresh' }),
    /writable/,
  );
  await assert.rejects(nativeSubagentOperation(reg, { ...send, message: 'different' }), /Conflicting/);
  const inspecting = nativeSubagentOperation(reg, { ...parent, childId: 'child' });
  const command = reg.commandsAfter('registered').commands.at(-1);
  assert.equal(command.type, 'agent.subagent.inspect');
  reg.appendEvent('registered', {
    type: 'agent.subagent.inspect.result',
    commandId: command.commandId,
    writable: false,
    status: 'waitingOnApproval',
  });
  const checked = await inspecting;
  assert.equal(checked.agents[0].canSend, false);
  assert.equal(checked.agents[0].status, 'waitingOnApproval');
  assert.deepEqual(reg.eventsAfter(0).events, []);
  // A timeout can mean the native write succeeded but the wrapper's ACK
  // was lost. The next attempt must ask only for that delivery's receipt.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const withoutAck = { ...send, messageId: 'lost' };
  const expired = assert.rejects(nativeSubagentOperation(reg, withoutAck), /unconfirmed/);
  t.mock.timers.tick(15000);
  await expired;
  const reconcile = nativeSubagentOperation(reg, withoutAck);
  const lookup = reg.commandsAfter('registered').commands.at(-1);
  assert.equal(lookup.receiptOnly, true);
  reg.appendEvent('registered', {
    type: 'agent.subagent.inspect.result',
    commandId: lookup.commandId,
    accepted: true,
  });
  let resolved = false;
  reconcile.then(() => {
    resolved = true;
  });
  await Promise.resolve();
  assert.equal(resolved, false);
  reg.appendEvent('registered', {
    type: 'agent.subagent.input.result',
    commandId: lookup.commandId,
    accepted: true,
  });
  assert.deepEqual(await reconcile, { accepted: true });
  const orphan = await handleCodexSubagentInput(assert.fail, () => 'parent', lookup, {
    sendEvent: async (e) => assert.equal(e.uncertain, true),
  });
  assert.equal(orphan, false);
  // Stale probe completion must not re-enable a detached session.
  const replacement = registry('codex', { supportsSubagentInput: true });
  const reading = nativeSubagentOperation(replacement, { ...parent, childId: 'child' });
  const inspect = replacement.commandsAfter('registered').commands.at(-1);
  replacement.unregister('registered');
  replacement.appendEvent('registered', {
    type: 'agent.subagent.inspect.result',
    commandId: inspect.commandId,
    writable: true,
  });
  assert.equal((await reading).agents[0].canSend, false);
  reg.unregister('registered');
  assert.equal(nativeSubagentPage(reg, parent).agents[0].canSend, false);
});

test('Codex never steers the parent, restarts a blocked turn or follows a fork', async () => {
  for (const scenario of [
    'idle',
    'active',
    'waiting',
    'notLoaded',
    'foreign',
    'fork',
    'expired',
    'changed',
  ]) {
    const calls = [];
    const input = {
      ownerId: 'root',
      childId: 'child',
      message: 'child only',
      expiresAt: Date.now() + (scenario === 'expired' ? -1 : 5000),
    };
    const rpc = async (method, params) => {
      calls.push([method, params]);
      if (method === 'thread/read') {
        if (params.threadId === 'middle')
          return { thread: { id: 'middle', parentThreadId: scenario === 'foreign' ? null : 'root' } };
        return {
          thread: {
            id: 'child',
            parentThreadId: scenario === 'fork' ? null : 'middle',
            forkedFromId: 'root',
            status: {
              type: scenario === 'waiting' ? 'active' : scenario,
              activeFlags: scenario === 'waiting' ? ['waitingOnApproval'] : [],
            },
          },
        };
      }
      if (method === 'thread/turns/list') return { data: [{ id: 'current', status: 'inProgress' }] };
      return method === 'turn/start' ? { turn: { id: 'next' } } : { turnId: 'current' };
    };
    const accepted = await sendCodexSubagentInput(rpc, scenario === 'changed' ? 'different' : 'root', input);
    assert.equal(accepted, ['active', 'idle'].includes(scenario), scenario);
    const writes = calls.filter(([method]) => method.startsWith('turn/'));
    assert.equal(writes.length, accepted ? 1 : 0);
    if (accepted) {
      assert.equal(writes[0][1].threadId, 'child');
      assert.equal(writes[0][0], scenario === 'active' ? 'turn/steer' : 'turn/start');
      if (scenario === 'active') assert.equal(writes[0][1].expectedTurnId, 'current');
    }
  }
});

test('daemon reconnect and concurrent replay preserve one native write and one receipt per request', async () => {
  let owner = 'parent',
    writes = 0,
    release;
  const ready = new Promise((r) => {
    release = r;
  });
  const events = [];
  const bridge = { sendEvent: async (e) => events.push(e) };
  const rpc = async (method) => {
    if (method === 'thread/read')
      return { thread: { id: 'child', parentThreadId: 'parent', status: { type: 'idle' } } };
    assert.equal(method, 'turn/start');
    writes++;
    await ready;
    return { turn: { id: 't' } };
  };
  const command = {
    type: 'agent.subagent.input',
    ownerId: 'parent',
    childId: 'child',
    message: 'once',
    messageId: 'msg',
    expiresAt: Date.now() + 5000,
  };
  const run = (commandId, extra = {}) =>
    handleCodexSubagentInput(rpc, () => owner, { ...command, commandId, ...extra }, bridge);
  const first = run('old-daemon'),
    second = run('new-daemon');
  release();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(writes, 1);
  assert.equal(await run('same-id-new-text', { message: 'changed' }), false);
  assert.equal(await run('late-replay'), true);
  owner = 'resumed-root';
  assert.equal(await run('old-parent'), false);
  assert.equal(writes, 1);
  assert.deepEqual(
    events.map((e) => e.commandId),
    ['old-daemon', 'new-daemon', 'same-id-new-text', 'late-replay', 'old-parent'],
  );
});

test('switching parent during ancestry lookup or changing the active turn never redirects a write', async () => {
  for (const scenario of ['switch', 'cycle', 'pending-input', 'stale-turn', 'inspect-foreign']) {
    let owner = 'parent',
      writes = 0;
    const events = [];
    const rpc = async (method, p) => {
      if (method === 'thread/read' && p.threadId === 'child')
        return {
          thread: {
            id: 'child',
            parentThreadId: 'middle',
            status: {
              type: 'active',
              activeFlags: scenario === 'pending-input' ? ['waitingOnUserInput'] : [],
            },
          },
        };
      if (method === 'thread/read') {
        if (scenario === 'switch') owner = 'resumed';
        return {
          thread: {
            id: 'middle',
            parentThreadId: scenario === 'cycle' ? 'child' : scenario === 'inspect-foreign' ? null : 'parent',
          },
        };
      }
      if (method === 'thread/turns/list') return { data: [{ id: 'turn-a', status: 'inProgress' }] };
      writes++;
      assert.equal(method, 'turn/steer');
      assert.equal(p.expectedTurnId, 'turn-a');
      throw new Error('stale turn');
    };
    const inspect = scenario === 'inspect-foreign';
    await handleCodexSubagentInput(
      rpc,
      () => owner,
      {
        type: inspect ? 'agent.subagent.inspect' : 'agent.subagent.input',
        ownerId: 'parent',
        childId: 'child',
        message: 'x',
        messageId: 'm',
        commandId: 'cmd',
        expiresAt: Date.now() + 5000,
      },
      { sendEvent: async (e) => events.push(e) },
    );
    assert.equal(inspect ? events[0].writable : events[0].accepted, false, scenario);
    assert.equal(writes, scenario === 'stale-turn' ? 1 : 0, scenario);
  }
});

test('a read RPC failure can be retried; an unconfirmed native write is never repeated', async () => {
  for (const failure of ['read', 'uncertain', 'bad-receipt']) {
    let reads = 0,
      writes = 0;
    const events = [];
    const bridge = { sendEvent: async (e) => events.push(e) };
    const rpc = async (method) => {
      if (method === 'thread/read') {
        if (++reads === 1 && failure === 'read') throw new Error('offline before write');
        return { thread: { id: 'child', parentThreadId: 'root', status: { type: 'idle' } } };
      }
      writes++;
      if (failure === 'uncertain') throw new Error('response lost');
      return failure === 'bad-receipt' ? {} : { turn: { id: 'ok' } };
    };
    const command = {
      type: 'agent.subagent.input',
      ownerId: 'root',
      childId: 'child',
      message: 'test',
      messageId: 'stable',
      expiresAt: Date.now() + 3000,
    };
    for (let i = 0; i < 2; i++)
      await handleCodexSubagentInput(rpc, () => 'root', { ...command, commandId: 'attempt' + i }, bridge);
    assert.equal(events[0].uncertain, failure !== 'read', failure);
    assert.equal(events[1].accepted, failure === 'read', failure);
    assert.equal(writes, 1, failure);
  }
});
test('Claude live append, incomplete JSONL, parent change, deleted session and team boundaries', async (t) => {
  const dir = temp(t);
  const transcript = join(dir, 'parent.jsonl');
  const reg = registry('claude', { transcriptPath: transcript });
  assert.deepEqual(nativeSubagentPage(reg, parent).agents, []);
  const childFile = join(dir, 'parent', 'subagents', 'agent-a.jsonl');
  const row = (uuid, text) =>
    JSON.stringify({ uuid, type: 'assistant', message: { content: [{ type: 'text', text }] } });
  const complete = row('1', 'first') + '\n';
  file(childFile, complete + '{"type":');
  const read = () => nativeSubagentPage(reg, { ...parent, childId: 'a' });
  assert.deepEqual(
    read().messages.map((m) => m.text),
    ['first'],
  );
  file(childFile, complete + row('2', 'second'));
  assert.deepEqual(
    read().messages.map((m) => m.text),
    ['first', 'second'],
  );
  assert.equal(reg.commandsAfter('registered').commands.length, 0);
  reg.update('registered', { nativeSessionId: 'different', transcriptPath: join(dir, 'different.jsonl') });
  assert.throws(read, /belong/);
  reg.catalog = { isDeletedIdentity: () => true };
  assert.throws(read, /deleted/);
  assert.throws(
    () =>
      nativeSubagentPage(
        registry('claude', { sessionKind: 'collaboration', transcriptPath: transcript }),
        parent,
      ),
    /interactive/,
  );
});

test('AGY child discovery, completion, sibling isolation and catalog restore', async (t) => {
  const home = temp(t);
  const reg = registry('agy');
  const read = (client, childId) => nativeSubagentPage(client, { ...parent, childId }, { home });
  assert.deepEqual(read(reg).agents, []);
  const dbPath = join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  t.after(() => db.close());
  db.exec(
    'CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,agent_name TEXT,parent_conversation_id TEXT,status TEXT)',
  );
  const add = db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)');
  for (const id of ['a', 'b']) add.run(id, '', 'reader', 'parent', '');
  const step = (n, status, content) =>
    JSON.stringify({ step_index: n, type: 'PLANNER_RESPONSE', status, content }) + '\n';
  const log = agyTranscriptPath('a', home);
  file(agyTranscriptPath('b', home), step(1, 'DONE', 'other child'));
  const progress = step(1, 'IN_PROGRESS', 'partial');
  file(log, progress + '{"step_');
  assert.deepEqual(read(reg, 'a').messages, []);
  file(log, progress + step(1, 'DONE', 'first') + step(2, 'DONE', 'second'));
  assert.deepEqual(
    read(reg, 'a').messages.map((m) => m.text),
    ['first', 'second'],
  );
  assert.deepEqual(
    read(reg, 'b').messages.map((m) => m.text),
    ['other child'],
  );
  assert.equal(reg.commandsAfter('registered').commands.length, 0);
  reg.unregister('registered');
  const restored = new ExternalAgentRegistry({
    catalog: {
      listRunsForRegistry: () => [
        {
          originrouter_session_id: 'registered',
          native_session_id: 'parent',
          status: 'stopped',
          agent_type: 'agy',
        },
      ],
    },
  });
  assert.deepEqual(read(restored, 'a').messages, read(reg, 'a').messages);
  assert.ok(read(restored).agents.every((a) => !a.canSend));
  await assert.rejects(
    nativeSubagentOperation(restored, {
      ...parent,
      operation: 'send',
      childId: 'a',
      messageId: 'x',
      message: 'wrong',
    }),
    /unavailable/,
  );
  assert.equal(restored.require('registered').commands.length, 0);
});
