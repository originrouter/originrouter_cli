import { SessionAttachmentStore } from "../src/attachments/sessionAttachmentStore.js";
import test from 'node:test';
import assert from 'node:assert/strict';
import { acquireThreadLock, setThreadLockChild, releaseThreadLock } from '../src/local/threadLock.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, appendFileSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { agyManagedCommand, agySessionArguments, replaceAgyFlags } from '../src/adapters/agy/nativeLaunch.js';
import { AgyNativeScreen, agyNativeConfirmationPanel, agyScreenState } from '../src/adapters/agy/nativeScreen.js';
import { AgyNativeExecutor } from '../src/adapters/agy/nativeExecutor.js';
import { agyQuestions, questionSelection } from '../src/adapters/agy/nativeQuestions.js';
import { agyEffortVariants, parseAgyModels, agyFooterConfiguration, agyNativeMenusSupported } from '../src/adapters/agy/nativeCatalog.js';
import { AgyNativeQueueStore } from '../src/adapters/agy/nativeQueue.js';
import { stageMessageAttachments, buildPtyPromptText } from '../src/attachments/attachmentDelivery.js';
import { configureAgyDeviceMcp } from '../src/adapters/agy/mcpSettings.js';
import { recordAgyConversation } from './fixtures/agyConversationFamily.js';
import { AgyAdapter } from '../src/adapters/agyAdapter.js';
import { agyTranscriptPath, agyTranscriptItems, readAgyConversationHistory } from '../src/adapters/agy/history.js';

const fixture = () => mkdtempSync(join(tmpdir(), 'or-agy-unified-test-'));
test('terminal and App use native sessions; only recorded ACP conversations keep ACP', () => {
  assert.equal(agyManagedCommand(null), 'agy');
  assert.equal(agyManagedCommand({ runs: [{ runtime: 'agy-pty' }] }), 'agy');
  assert.equal(agyManagedCommand({ runs: [{ runtime: 'agy-acp' }] }), 'agy-acp');
  assert.deepEqual(agySessionArguments(['--prompt-interactive', 'task', '--resume', 'exact-id']),
    { args: ['--conversation', 'exact-id'], initialMessage: 'task' });
  assert.deepEqual(replaceAgyFlags(['--conversation=old', '--model', 'old', '--effort=high', '--settings', 'own.json'],
    { conversation: 'exact-id', model: 'next', effort: null }), ['--settings', 'own.json', '--conversation', 'exact-id', '--model', 'next']);
});

test('native readiness follows the rendered terminal after clearing an old modal', async () => {
  let current;
  const screen = new AgyNativeScreen(text => { current = agyScreenState(text); }, 100, 30);
  try {
    screen.write('Do you trust the contents of this project?'); await screen.flush;
    assert.equal(current, 'needs_native_trust');
    screen.write('\x1b[2J\x1b[H>\r\n────────────\r\n? for shortcuts'); await screen.flush;
    assert.equal(current, 'idle');
    screen.write('\x1b[2J\x1b[HQuestion 1/1: Color?\r\n> 1. Red'); await screen.flush;
    assert.equal(current, 'question');
  } finally { screen.dispose(); }
});

test('reconfiguration keeps the wrapper alive but a new child exit still ends the run', async () => {
  const children = [], exits = [], starts = [];
  class Child extends EventEmitter {
    constructor() { super(); this.terminal = { pid: children.length + 100 }; children.push(this); }
    async start(options) { this.options = options; starts.push(options); return { pid: this.terminal.pid, executor: 'pty' }; }
    stop() { queueMicrotask(() => this.options.onExit({ code: 0 })); }
    write() {} resize() {} interrupt() {}
  }
  const executor = new AgyNativeExecutor({ resetScreen() {}, afterNativeStart() {} }, () => new Child());
  await executor.start({ command: 'agy', args: [], env: { TOKEN: 'old' }, onOutput() {}, onExit: x => exits.push(x) });
  await executor.restart({ args: ['--conversation', 'same'], env: { TOKEN: 'new' } });
  assert.equal(children.length, 2); assert.equal(exits.length, 0);
  assert.equal(starts[1].env.TOKEN, 'new');
  children[0].options.onExit({ code: 7 }); assert.equal(exits.length, 0);
  children[1].options.onExit({ code: 1 }); assert.deepEqual(exits, [{ code: 1 }]);
});

test('a local draft rejects remote input; busy native messages queue only once', async () => {
  const a = new AgyAdapter(); const writes = [];
  a.executor = { submitMessage: async text => writes.push(text) };
  try {
    a.screen.write('>\r\n────────────\r\n? for shortcuts'); await a.screen.flush;
    a.onTerminalInput('local draft'); assert.equal(await a.submitRemoteMessage(a.executor, 'remote', { messageId: 'r' }), false);
    a.userTyping = false; a.busy = true;
    assert.equal(await a.submitRemoteMessage(a.executor, 'remote', { messageId: 'r' }), true);
    assert.equal(await a.submitRemoteMessage(a.executor, 'remote', { messageId: 'r' }), true);
    assert.equal(a.messages.length, 1); assert.deepEqual(writes, []);
    a.busy = false; a.ready = true; await a.pump(); assert.deepEqual(writes, ['remote']);
  } finally { a.cleanup(); }
});

test('Ctrl+C remains available during remote question application', () => {
  const a = new AgyAdapter(); let interrupted = 0; a.inputTransaction = true;
  try { a.handleTerminalInput('\x03', { interrupt() { interrupted++; } }); assert.equal(interrupted, 1); }
  finally { a.cleanup(); }
});

test('question schemas parse string JSON, keep labels and reject ambiguous unsupported answers', () => {
  const q = agyQuestions({ questions: JSON.stringify([{ question: 'Color?', options: ['Red', 'Blue'], is_multi_select: true }]) });
  assert.equal(q[0].multiple, true); assert.equal(q[0].options[1].label, 'Blue');
  assert.deepEqual(questionSelection(q[0], ['Blue']), { indices: [1], other: null });
  assert.throws(() => questionSelection(q[0], ['custom']), /custom_answer_unavailable/);
  assert.equal(agyQuestions({ questions: 'not json' }), null);
});

test('an App question stays unconfirmed until the matching native tool and transcript result exist', async () => {
  const root = fixture(), a = new AgyAdapter();
  a.nativeMenus = true; a.nativeSessionId = 'native'; a.epoch = 1; a.sessionId = 'wrapper';
  const tool = { id: 'call', name: 'ask_question', args: { questions: [{ question: 'Color?', options: ['Red', 'Blue'] }] } };
  a.onHook({ conversationId: 'native', hookEventName: 'PreToolUse', stepIdx: 2, toolCall: tool });
  const entry = [...a.questions.values()][0]; a.transcriptPath = join(root, 'transcript.jsonl'); writeFileSync(a.transcriptPath, '');
  let cursor = 0, sent = false;
  const panel = () => `Question 1/1: Color?\n${cursor === 0 ? '>' : ' '} 1. Red\n${cursor === 1 ? '>' : ' '} 2. Blue\n  3. Write-in...`;
  a.screenText = panel();
  a.executor = { write(key) { if (key === '\x1b[B') cursor++; if (key === '\r') sent = true; a.screenText = panel(); } };
  let finished = false;
  const result = a.resolvePermission({ interactionId: entry.id, action: 'submit', response: { answers: { q1: 'Blue' } } }).then(x => { finished = true; return x; });
  try {
    await delay(150); assert.equal(sent, true); assert.equal(finished, false);
    a.onHook({ conversationId: 'native', hookEventName: 'PostToolUse', stepIdx: 99, toolCall: tool, error: '' });
    writeFileSync(a.transcriptPath, JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'A1: Blue' }));
    a.completeQuestions(); assert.equal(finished, false);
    a.onHook({ conversationId: 'native', hookEventName: 'PostToolUse', stepIdx: 2, toolCall: tool, error: '' });
    writeFileSync(a.transcriptPath, JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'A1: Blue' }));
    a.completeQuestions(); assert.equal(await result, true);
    assert.equal(a.questions.size, 0);
  } finally { a.cleanup(); rmSync(root, { recursive: true, force: true }); }
});

test('running transcript rows are not final tool results and ends key on the step', () => {
  const row = { step_index: 4, type: 'GENERIC', status: 'RUNNING', content: '' };
  assert.equal(agyTranscriptItems(JSON.stringify(row)).length, 0);
  const items = agyTranscriptItems(JSON.stringify({ ...row, status: 'DONE', content: 'actual result' }), { includeToolStarts: false });
  assert.equal(items[0].event.callId, 'step-4'); assert.equal(items[0].event.content, 'actual result');
  // Completed planner + result rows share the deterministic step id across
  // history and live modes; an active-tail in-flight tool also carries its
  // deterministic `step-${planner + 1 + idx}` id so history and live PreToolUse
  // hooks merge without duplicate running rows, while a superseded unexecuted
  // tool keeps its planner id and never shifts later turns.
  const planner = { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: {} }, { name: 'edit_file', args: {} }] };
  const history = agyTranscriptItems([planner, { ...row, status: 'DONE', content: 'x' }].map(JSON.stringify).join('\n'));
  const starts = history.filter(i => i.event?.type === 'agent.tool_call.start');
  const end = history.find(i => i.event?.type === 'agent.tool_call.end');
  assert.equal(starts[0].event.callId, 'step-4'); assert.equal(end.event.callId, 'step-4');
  assert.equal(starts[1].event.callId, 'step-5');
  const superseded = agyTranscriptItems([
    planner,
    { ...row, status: 'DONE', content: 'x' },
    { step_index: 5, type: 'USER_INPUT', content: '<USER_REQUEST>next</USER_REQUEST>' },
    { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: {} }] },
    { step_index: 7, type: 'GENERIC', status: 'DONE', content: 'ok' },
  ].map(JSON.stringify).join('\n'));
  const supersededStarts = superseded.filter(i => i.event?.type === 'agent.tool_call.start');
  const supersededEnds = superseded.filter(i => i.event?.type === 'agent.tool_call.end');
  assert.deepEqual(supersededStarts.map(i => i.event.callId), ['step-4', 'agy-step-3:tool-1', 'step-7']);
  assert.deepEqual(supersededEnds.map(i => i.event.callId), ['step-4', 'step-7']);
});

test('RUNNING generic rows never drift subsequent planner tool callId pairing', () => {
  const rows = [
    { step_index: 10, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 99' } }] },
    { step_index: 11, type: 'GENERIC', status: 'RUNNING', content: '' },
    { step_index: 12, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'curl health' } }] },
    { step_index: 13, type: 'GENERIC', status: 'DONE', content: 'HTTP 200' },
    { step_index: 14, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
      { name: 'run_command', args: { CommandLine: 'curl -X POST' } },
      { name: 'run_command', args: { CommandLine: 'grep .env' } },
    ] },
  ];
  const items = agyTranscriptItems(rows.map(JSON.stringify).join('\n'));
  const starts = items.filter(i => i.event?.type === 'agent.tool_call.start').map(i => i.event.callId);
  const ends = items.filter(i => i.event?.type === 'agent.tool_call.end').map(i => i.event.callId);
  assert.deepEqual(starts, ['step-11', 'step-13', 'step-15', 'step-16']);
  assert.deepEqual(ends, ['step-13']);
});

test('a resumed adapter re-emits nothing, then ends carry the deterministic step id', () => {
  const root = fixture();
  try {
    const rows = [
      { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>go</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: {} }] },
      { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'data' },
    ];
    const path = agyTranscriptPath('native', root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows.map(JSON.stringify).join('\n'));
    const a = new AgyAdapter({ args: ['--conversation', 'native'], cwd: root, home: root });
    assert.deepEqual(a.scanStructuredEvents(), [], 'a resume must re-emit nothing');
    writeFileSync(a.transcriptPath, [...rows, { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'more' }].map(JSON.stringify).join('\n'));
    const ends = a.scanStructuredEvents().filter(e => e.type === 'agent.tool_call.end');
    assert.equal(ends.length, 1);
    assert.equal(ends[0].callId, 'step-4');
    a.cleanup();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('effort changes use only account-advertised model variants', () => {
  const models = parseAgyModels('flash-low\tGemini Flash (Low)\nflash-high\tGemini Flash (High)\nother\tOther Model\nPlease login');
  assert.deepEqual(agyEffortVariants(models, 'flash-low'), [{ effort: 'low', model: 'flash-low' }, { effort: 'high', model: 'flash-high' }]);
  assert.deepEqual(agyEffortVariants(models, 'other'), []);
});

test('legacy content stages privately and refuses client paths and invalid image bytes', async () => {
  const root = fixture();
  try {
    const store = new SessionAttachmentStore(root);
    const context = { store, conversationKey: 'conversation' };
    const staged = await stageMessageAttachments('task', { content: [
      { type: 'resource', resource: { uri: 'originrouter-attachment:notes.txt', text: 'USER_CONTEXT' } },
    ] }, context);
    assert.equal(readFileSync(staged[0].localPath, 'utf8'), 'USER_CONTEXT');
    const prompt = buildPtyPromptText('task', staged);
    assert.ok(prompt.includes(staged[0].localPath));
    assert.ok(!prompt.includes('USER_CONTEXT'));
    await assert.rejects(stageMessageAttachments('', { content: [
      { type: 'image', mimeType: 'image/png', data: Buffer.from('not png').toString('base64') },
    ] }, context), /invalid_attachments/);
    await assert.rejects(stageMessageAttachments('', { content: [
      { type: 'resource', resource: { uri: '/etc/passwd', text: 'ignored' } },
    ] }, context), /invalid_attachments/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('MCP registration preserves user configuration and bare agy exposes no device tools', async () => {
  const root = fixture();
  try {
    mkdirSync(join(root, '.gemini/config'), { recursive: true });
    writeFileSync(join(root, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: { own: { command: 'user-server' } } }));
    await configureAgyDeviceMcp({ home: root });
    assert.equal(JSON.parse(readFileSync(join(root, '.gemini/config/mcp_config.json'))).mcpServers.own.command, 'user-server');
    const env = { ...process.env }; delete env.ORIGINROUTER_AGY_MCP_SESSION; delete env.ORIGINROUTER_AGY_MCP_BIN;
    const output = execFileSync(process.execPath, [join(root, '.gemini/config/originrouter/agy-device-mcp-forwarder.cjs')],
      { env, input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n', encoding: 'utf8' });
    assert.deepEqual(JSON.parse(output).result.tools, []);
    await configureAgyDeviceMcp({ home: root, remove: true });
    assert.deepEqual(JSON.parse(readFileSync(join(root, '.gemini/config/mcp_config.json'))), { mcpServers: { own: { command: 'user-server' } } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('native queue recovery separates unsent intents from ambiguous submitted messages', () => {
  const root = fixture();
  try {
    const store = new AgyNativeQueueStore(root, '../../same-conversation');
    store.write([{ id: 'queued', text: 'not sent' }], { id: 'in-flight', text: 'possibly sent' }, ['confirmed']);
    const recovered = new AgyNativeQueueStore(root, '../../same-conversation').read();
    assert.equal(recovered.pending[0].id, 'queued');
    assert.equal(recovered.inFlight.id, 'in-flight');
    assert.deepEqual(recovered.confirmed, ['confirmed']);
    assert.ok(store.file.startsWith(join(root, 'agy-pending')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the native menus ride the 1.5 line past the version they shipped with', () => {
  assert.equal(agyNativeMenusSupported('1.5.13'), true);
  assert.equal(agyNativeMenusSupported('1.5.16'), true);
  assert.equal(agyNativeMenusSupported('1.5.12'), false);
  assert.equal(agyNativeMenusSupported('1.6.0'), false);
  assert.equal(agyNativeMenusSupported('2.0.0'), false);
  assert.equal(agyNativeMenusSupported(null), false);
  assert.equal(agyNativeMenusSupported('not a version'), false);
});

test('catalog observations distinguish thinking models from effort variants in the current footer', () => {
  const models = parseAgyModels('flash-low\tGemini Flash (Low)\nflash-high\tGemini Flash (High)\nsonnet\tClaude Sonnet (Thinking)');
  assert.deepEqual(agyFooterConfiguration(models, '? for shortcuts   auto · Claude Sonnet · high'), { mode: 'auto', model: 'sonnet', name: 'Claude Sonnet', effort: 'high' });
  assert.deepEqual(agyFooterConfiguration(models, '? for shortcuts   plan · Gemini Flash · low'), { mode: 'plan', model: 'flash-low', name: 'Gemini Flash', effort: 'low' });
  assert.equal(agyFooterConfiguration(models, Array.from({length: 10},(_,i)=>i===0?'auto · Gemini Flash · high':'plain').join('\n')), null);
});

test('a native receipt tolerates terminal trimming and persists the confirmed message ID', () => {
  const root = fixture(), a = new AgyAdapter();
  try {
    a.nativeSessionId = 'native'; a.transcriptPath = join(root, 'transcript.jsonl');
    a.queueStore = new AgyNativeQueueStore(root, 'conversation');
    a.inFlightMessage = { id: 'attachment-message', text: 'user attachment\n' };
    writeFileSync(a.transcriptPath, JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>user attachment</USER_REQUEST>' }));
    assert.ok(a.scanStructuredEvents().some(e=>e.type==='agent.message.result'&&e.accepted===true));
    assert.equal(a.inFlightMessage, null);
    assert.deepEqual(a.queueStore.read().confirmed, ['attachment-message']);
  } finally { a.cleanup(); rmSync(root, { recursive: true, force: true }); }
});

test('an interrupted AGY submission cannot claim the retry or a later identical message', () => {
  const root = fixture(), adapter = new AgyAdapter();
  adapter.nativeSessionId = 'native';
  adapter.transcriptPath = join(root, 'transcript.jsonl');
  adapter.queueStore = new AgyNativeQueueStore(root, 'conversation');
  const row = step_index => JSON.stringify({ step_index, type: 'USER_INPUT', status: 'DONE',
    content: 'hello', created_at: new Date().toISOString() }) + '\n';
  try {
    adapter.inFlightMessage = { id: 'abandoned', text: 'hello' };
    adapter.noteSubmittedInput('hello', 'abandoned');
    adapter.onInterrupt();
    adapter.inFlightMessage = { id: 'retry', text: 'hello' };
    adapter.noteSubmittedInput('hello', 'retry');
    writeFileSync(adapter.transcriptPath, row(1) + row(2));
    const live = adapter.scanStructuredEvents();
    assert.deepEqual(live.filter(e => e.eventId?.startsWith('native:')).map(e => e.receiptEventId),
      ['local-message-retry', undefined]);
    assert.deepEqual(live.filter(e => e.type === 'agent.message.result').map(e => [e.messageId, e.accepted]),
      [['abandoned', false], ['retry', true]]);
  } finally { adapter.cleanup(); rmSync(root, { recursive: true, force: true }); }
});

test('AGY compaction failure and cancellation survive reopening, and a native checkpoint wins', () => {
  const root = fixture();
  try {
    for (const phase of ['failed', 'aborted']) {
      const adapter = new AgyAdapter();
      adapter.historyStateDir = root;
      adapter.nativeSessionId = phase;
      const path = adapter.transcriptPath = agyTranscriptPath(phase, root);
      mkdirSync(dirname(path), { recursive: true });
      const opts = { stateDir: root };
      const add = (step_index, type, content, extra = {}) => appendFileSync(path, JSON.stringify({
        step_index, type, content, status: 'DONE', created_at: new Date().toISOString(), ...extra,
      }) + '\n');
      adapter.noteSubmittedInput('/compact keep decisions', `cmd-${phase}`, true);
      // Also cover cancellation before the native input row has been flushed.
      if (phase === 'failed') {
        add(1, 'USER_INPUT', '/compact keep decisions');
        adapter.onHook({ hookEventName: 'Stop', conversationId: phase, error: 'native failure', fullyIdle: true });
      } else {
        adapter.onInterrupt();
        add(1, 'USER_INPUT', '/compact keep decisions');
      }
      const live = adapter.scanStructuredEvents();
      const submitted = live.find(e => e.phase === 'submitted');
      assert.ok(live.some(e => e.commandRequestId === `cmd-${phase}` && e.phase === phase &&
        e.operationId === submitted.operationId));
      adapter.cleanup();
      const history = () => readAgyConversationHistory(path, opts).messages.map(row => row.event);
      assert.deepEqual(history().map(e => [e.operationId, e.phase]), [[submitted.operationId, phase]]);
      add(2, 'ERROR_MESSAGE', 'private details');
      assert.equal(readAgyConversationHistory(path).messages[1].event.phase, 'failed');
      add(3, 'CHECKPOINT', '# Resuming from a compaction\nprivate summary', { source: 'SYSTEM' });
      assert.ok(history().some(e => e.phase === 'completed' && e.operationId === submitted.operationId));
      assert.ok(!JSON.stringify(history()).includes('private'));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('compaction and same-second dialogue retain native identity in live and history', () => {
  const home = fixture(), adapter = new AgyAdapter({ home });
  const path = agyTranscriptPath('native', home);
  mkdirSync(dirname(path), { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  const stamp = new Date((now - 1) * 1000).toISOString();
  const rows = [
    { step_index: 4159, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>/compact</USER_REQUEST>', created_at: stamp },
    { step_index: 4161, type: 'CHECKPOINT', status: 'DONE', source: 'SYSTEM', content: '# Resuming from a compaction\nprivate summary', created_at: stamp },
    { step_index: 4162, type: 'USER_INPUT', status: 'DONE', content: 'hello', created_at: stamp },
    { step_index: 4163, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'hello reply', created_at: stamp },
  ];
  try {
    adapter.nativeSessionId = 'native';
    adapter.transcriptPath = path;
    adapter.noteSubmittedInput('/compact', 'cmd-1', true);
    adapter.noteSubmittedInput('hello', 'hello-1');
    writeFileSync(path, rows.map(JSON.stringify).join('\n') + '\n');
    const live = adapter.scanStructuredEvents();
    const page = readAgyConversationHistory(path).messages;
    const operations = live.filter(e => e.activity?.startsWith('context_compact'));
    assert.deepEqual(operations.map(e => e.phase), ['submitted', 'completed']);
    assert.equal(operations[0].commandRequestId, 'cmd-1');
    assert.equal(operations[0].operationId, operations[1].operationId);
    assert.equal(page[1].event.operationId, operations[1].operationId);
    assert.ok(!JSON.stringify(page).includes('private summary'));
    const user = live.find(e => e.eventId === 'native:agy-step-4162');
    assert.equal(user.receiptEventId, 'local-message-hello-1');
    assert.equal(user.createdAt, now - 1);
    assert.ok(live.indexOf(user) < live.findIndex(e => e.eventId === 'native:agy-step-4163'));
  } finally { adapter.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('a live native child keeps the conversation locked after its wrapper disappears', () => {
  const root = fixture();
  try {
    const lock = acquireThreadLock('same-native', { dir: root, pid: 111, startedAt: 1000, isAlive: () => false });
    assert.equal(setThreadLockChild(lock, 222, 2000, { pid: 111 }), true);
    const contender = acquireThreadLock('same-native', { dir: root, pid: 333, startedAt: 3000,
      isAlive: pid => pid === 222 });
    assert.equal(contender.ok, false); assert.equal(contender.holder.childPid, 222);
    assert.equal(releaseThreadLock(lock, { pid: 111, isAlive: pid => pid === 222 }), false);
    assert.equal(releaseThreadLock(lock, { pid: 111, isAlive: () => false }), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('native MCP uses its own namespace and preserves a user or ACP server name', async () => {
  const root = fixture();
  try {
    mkdirSync(join(root, '.gemini/config'), { recursive: true });
    const file = join(root, '.gemini/config/mcp_config.json');
    writeFileSync(file, JSON.stringify({ mcpServers: { originrouter_device: { command: 'user-owned-acp-server' } } }));
    await configureAgyDeviceMcp({ home: root });
    const configured = JSON.parse(readFileSync(file));
    assert.equal(configured.mcpServers.originrouter_device.command, 'user-owned-acp-server');
    assert.ok(configured.mcpServers.originrouter_native_device);
    await configureAgyDeviceMcp({ home: root, remove: true });
    assert.deepEqual(JSON.parse(readFileSync(file)), { mcpServers: { originrouter_device: { command: 'user-owned-acp-server' } } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('background and foreground subagents keep the same run and scoped tool approvals', async () => {
  const home = fixture();
  const a = new AgyAdapter({ home, args: ['--conversation', 'main'] });
  const writes = [], focus = [];
  a.sessionId = 'wrapper';
  a.timeoutMs = 3000;
  a.executor = { submitMessage: async text => writes.push(text) };
  a.conversationLog = { read: () => focus.splice(0) };
  const tool = { name: 'read_file', id: 'same-step' };
  const request = conversationId => fetch(a.hookServer.env.ORIGINROUTER_AGY_HOOK_URL, {
    method: 'POST', headers: { authorization: 'Bearer ' + a.hookServer.env.ORIGINROUTER_AGY_HOOK_TOKEN },
    body: JSON.stringify({ hookEventName: 'PreToolUse', conversationId, toolCall: tool }),
  }).then(r => r.json());
  try {
    recordAgyConversation(home, 'main');
    recordAgyConversation(home, 'worker', 'main', 1);
    recordAgyConversation(home, 'other');
    await a.openBroker();
    a.onHook({ conversationId: 'main', hookEventName: 'PreInvocation', modelName: 'parent-model' });
    const parentRequest = request('main');
    assert.ok(await a.waitFor(() => a.hookServer.pending.has('main:same-step')));
    const nestedRequest = request('nested');
    await delay(80);
    recordAgyConversation(home, 'nested', 'worker', 2);
    assert.ok(await a.waitFor(() => a.hookServer.pending.has('nested:same-step')));
    a.onHook({ conversationId: 'nested', hookEventName: 'Stop', fullyIdle: true, modelName: 'child-model' });
    // A different root's hook alone is not a TUI navigation event either.
    a.onHook({ conversationId: 'other', hookEventName: 'PreInvocation' });
    assert.equal((await request('other')).decision, 'deny');
    focus.push('worker');
    a.observeScreen('>\n────────────\n? for shortcuts');
    assert.equal(await a.renameWhenIdle('main', 'new title'), false);
    assert.equal(a.busy, true);
    assert.equal(a.sessionModel, 'parent-model');
    const events = a.scanStructuredEvents();
    assert.equal(events.filter(e => e.type === 'agent.interaction.requested').length, 2);
    assert.equal(events.filter(e => e.type === 'agent.tool_call.start').length, 1);
    assert.ok(!events.some(e => ['agent.session.start', 'agent.task.complete'].includes(e.type)));
    assert.equal(a.hookServer.resolve('nested:same-step', 'deny'), true);
    assert.equal(a.hookServer.resolve('main:same-step', 'allow'), true);
    assert.equal((await nestedRequest).decision, 'deny');
    assert.equal((await parentRequest).decision, 'auto_approve');
    a.onHook({ conversationId: 'main', hookEventName: 'Stop', fullyIdle: true });
    a.messages.push({ id: 'q', text: 'for the parent' });
    await a.pump();
    assert.deepEqual(writes, []);
    focus.push('main');
    a.observeScreen('>\n────────────\n? for shortcuts');
    await a.pump();
    assert.deepEqual(writes, ['for the parent']);
    focus.push('other');
    assert.deepEqual(a.scanStructuredEvents().filter(e => e.type === 'agent.session.start').map(e => e.sessionId), ['other']);
    assert.deepEqual(a.scanStructuredEvents(), []);
  } finally { a.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('unknown foreground waits for native lineage and a child hook cannot claim an unnamed launch', async () => {
  const home = fixture(), a = new AgyAdapter({ home });
  const focus = [];
  a.conversationLog = { read: () => focus.splice(0) };
  try {
    a.onHook({ conversationId: 'worker', hookEventName: 'PreInvocation' });
    assert.equal(a.nativeSessionId, null);
    recordAgyConversation(home, 'main');
    recordAgyConversation(home, 'worker', 'main', 1);
    a.onHook({ conversationId: 'worker', hookEventName: 'PreInvocation' });
    assert.equal(a.nativeSessionId, null);
    focus.push('main');
    assert.equal(a.scanStructuredEvents()[0].sessionId, 'main');
    focus.push('unindexed');
    assert.deepEqual(a.scanStructuredEvents(), []);
    focus.push('main');
    recordAgyConversation(home, 'unindexed');
    assert.deepEqual(a.scanStructuredEvents(), []);
    focus.push('late-root');
    assert.deepEqual(a.scanStructuredEvents(), []);
    recordAgyConversation(home, 'late-root');
    assert.ok(await a.waitFor(() => a.scanStructuredEvents().some(e => e.type === 'agent.session.start' && e.sessionId === 'late-root')));
  } finally { a.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('late binding baselines older rows while preserving the current turn', () => {
  const home = fixture();
  const a = new AgyAdapter({ args: ['--continue'], cwd: home, home });
  try {
    const path = agyTranscriptPath('thread', home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, [
      { step_index: 1, type: 'USER_INPUT', content: 'old', created_at: '2020-01-01T00:00:00Z' },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'old-high',
        content: 'old answer', thinking: 'old thought', created_at: '2020-01-01T00:00:01Z' },
      { step_index: 3, type: 'USER_INPUT', content: 'current', created_at: new Date().toISOString() },
    ].map(JSON.stringify).join('\n'));
    recordAgyConversation(home, 'thread');
    a.onHook({ hookEventName: 'PreInvocation', conversationId: 'thread' });
    const events = a.scanStructuredEvents();
    assert.deepEqual(events.filter(e => e.eventId).map(e => e.text), ['current']);
    assert.equal(events.filter(e => e.type === 'agent.session.start').length, 1);
    assert.equal(a.modelStatusEvent().model, 'old-high');
    assert.deepEqual(a.scanStructuredEvents(), []);
    assert.deepEqual(readAgyConversationHistory(path).messages.map(m => m.sequence), [0, 1, 2, 3]);
  } finally { a.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('native foreground changes are detected without a hook and only from the owning PID', () => {
  const home = fixture();
  const log = join(home, 'custom.log');
  const a = new AgyAdapter({ args: ['--log-file', log], home, cwd: home });
  const id1 = '00000000-0000-0000-0000-000000000001';
  const id2 = '00000000-0000-0000-0000-000000000002';
  const line = id => 'I1124 09:50:33.678623     921 conversation_manager.go:1082] Streaming conversation ' + id;
  try {
    recordAgyConversation(home, id1);
    recordAgyConversation(home, id2);
    writeFileSync(log, 'I1124 09:50:33.678620      23 server.go:2650] Starting language server process with pid 1234\n' + line(id1) + '\n');
    a.afterNativeStart({ pid: 9876 }, 1);
    assert.ok(!a.scanStructuredEvents().some(e => e.type === 'agent.session.start'));
    a.afterNativeStart({ pid: 1234 }, 2);
    assert.equal(a.scanStructuredEvents().find(e => e.type === 'agent.session.start').sessionId, id1);
    appendFileSync(log, line(id2).slice(0, 40));
    assert.equal(a.scanStructuredEvents().length, 0);
    appendFileSync(log, line(id2).slice(40) + '\n');
    assert.equal(a.scanStructuredEvents().find(e => e.type === 'agent.session.start').sessionId, id2);
    a.onHook({ conversationId: id2 });
    assert.deepEqual(a.scanStructuredEvents(), []);
  } finally { a.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('late binding uses prelaunch byte offsets even for two messages in the same native second', () => {
  const home = fixture();
  const path = agyTranscriptPath('thread', home);
  mkdirSync(dirname(path), { recursive: true });
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const row = (index, content) => JSON.stringify({ step_index: index, type: 'USER_INPUT', content, created_at: timestamp }) + '\n';
  writeFileSync(path, row(0, '旧消息'));
  const a = new AgyAdapter({ home, args: ['-c'] });
  try {
    appendFileSync(path, row(1, '本轮消息'));
    recordAgyConversation(home, 'thread');
    a.onHook({ conversationId: 'thread' });
    assert.deepEqual(a.scanStructuredEvents().filter(e => e.eventId).map(e => e.text), ['本轮消息']);
    assert.deepEqual(a.scanStructuredEvents(), []);
  } finally { a.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('a foreground switch after a hook does not need the original ID to appear in the log', () => {
  const home = fixture(), path = join(home, 'native.log');
  const a = new AgyAdapter({ home, args: ['--log-file', path] });
  const first = '00000000-0000-0000-0000-000000000001', next = '00000000-0000-0000-0000-000000000002';
  try {
    recordAgyConversation(home, first);
    recordAgyConversation(home, next);
    a.afterNativeStart({ pid: 321 }, 1);
    a.onHook({ conversationId: first });
    a.scanStructuredEvents();
    a.lastHookAt = new Date(2026, 10, 24, 9, 50, 33, 500).getTime();
    a.conversationLog.nextLookup = 0;
    writeFileSync(path, [
      'I1124 09:50:32.000000 321 server.go:1] Starting language server process with pid 321',
      'I1124 09:50:33.001000 321 conversation_manager.go:1] Streaming conversation 00000000-0000-0000-0000-000000000003',
      'I1124 09:50:33.900000 321 conversation_manager.go:1] Streaming conversation ' + next, '',
    ].join('\n'));
    assert.deepEqual(a.scanStructuredEvents().filter(e => e.type === 'agent.session.start').map(e => e.sessionId), [next]);
  } finally { a.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('selection is available without a catalog or a previous turn, and follows the native footer', () => {
  const home = fixture(), dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ model: 'Orchestrator (Neon)', orchestrator: { planner: 'Gemini (High)' } }));
  const a = new AgyAdapter({ home, args: ['--conversation', 'empty'] });
  try {
    assert.equal(a.modelStatusEvent().model, 'Orchestrator (Neon)');
    assert.equal(a.effortStatusEvent().effort, 'high');
    a.observeScreen('>\n────────────\n? for shortcuts   plan · Gemini Pro · medium');
    assert.equal(a.modelStatusEvent().model, 'Gemini Pro');
    assert.equal(a.effortStatusEvent().effort, 'medium');
    assert.deepEqual(a.modelStatusEvent().availableModels, []);
  } finally { a.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('Orchestrator selection survives planner history, invocation hooks and terminal redraws', () => {
  const home = fixture();
  const path = agyTranscriptPath('resumed', home);
  mkdirSync(dirname(path), { recursive: true });
  const planner = 'gemini-4-neon-medium';
  writeFileSync(path, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: planner }));
  const a = new AgyAdapter({ home, args: ['--conversation', 'resumed', '--settings',
    JSON.stringify({ model: 'Orchestrator (Neon)', orchestrator: { planner: 'Gemini 4 Neon (Medium)' } })] });
  const screen = name => '>\n────────────\n? for shortcuts   plan · ' + name + ' · medium';
  const modelsSent = () => a.pendingEvents.splice(0).filter(e => e.type === 'agent.model.status').map(e => e.model);
  try {
    assert.equal(a.modelStatusEvent().model, 'Orchestrator (Neon)');
    a.observeScreen(screen('Orchestrator (Neon)'));
    modelsSent();
    a.onHook({ hookEventName: 'PreInvocation', modelName: planner });
    assert.equal(a.modelStatusEvent().model, 'Orchestrator (Neon)');
    a.models = parseAgyModels('orchestrator\tOrchestrator (Neon)\n' + planner + '\tGemini 4 Neon (Medium)');
    a.observeScreen(screen('Orchestrator (Neon)'));
    assert.deepEqual(modelsSent(), ['orchestrator']);
    for (const modelName of [planner, 'another-worker-high', planner]) {
      a.onHook({ hookEventName: 'PreInvocation', modelName });
      a.observeScreen(screen('Orchestrator (Neon)'));
      assert.equal(a.modelStatusEvent().model, 'orchestrator');
      assert.equal(a.effortStatusEvent().effort, 'medium');
    }
    assert.deepEqual(modelsSent(), []);
    a.observeScreen(screen('Gemini 4 Neon'));
    assert.deepEqual(modelsSent(), [planner]);
    a.onHook({ modelName: 'another-worker-high' });
    assert.equal(a.modelStatusEvent().model, planner);
  } finally { a.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('the native version discovered after process start also publishes attachment capabilities', async () => {
  const home = fixture();
  const a = new AgyAdapter({ home, loadCatalog: async () => ({ models: [], version: '1.5.16' }) });
  try {
    a.attachmentContext = () => ({ store: new SessionAttachmentStore(home), conversationKey: 'conv' });
    a.afterNativeStart({ pid: 321 }, 1);
    assert.equal(a.pendingEvents.find(e => e.type === 'agent.capabilities').promptCapabilities.attachments, true);
    a.pendingEvents = [];
    a.refreshCatalog();
    await delay(0);
    assert.equal(a.pendingEvents.find(e => e.type === 'agent.capabilities')?.promptCapabilities.image, true);
  } finally { a.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('a picker resume migrates queued images to the canonical conversation attachment directory', () => {
  const home = fixture();
  const a = new AgyAdapter({ home });
  try {
    a.stateDir = home; a.sessionId = 'provisional';
    const base = join(home, 'agy-attachments');
    mkdirSync(base);
    const old = mkdtempSync(join(base, 'session-'));
    const store = new SessionAttachmentStore(home);
    a.attachmentContext = () => ({ store, conversationKey: a.queueOwner || a.sessionId });
    assert.ok(a.bindQueueOwner(a.sessionId));
    const launch = a.buildLaunch();
    assert.ok(!launch.args.includes('--add-dir'));
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH1sAAAAASUVORK5CYII=', 'base64');
    const oldRoot = mkdtempSync(join(old, 'agy-attachment-'));
    const oldPath = join(oldRoot, 'image-1.png');
    writeFileSync(oldPath, png);
    const oldPrompt = `photo\n\nUser attached an image at ${JSON.stringify(oldPath)}. Inspect this image using your native file-reading tool when relevant.\n`;
    const queue = new AgyNativeQueueStore(home, 'canonical');
    queue.write([{ id: 'image', text: oldPrompt, attachmentRoot: oldRoot }]);
    assert.ok(a.bindQueueOwner('canonical'));
    const [message] = queue.read().pending;
    assert.equal(message.attachmentRoot, undefined);
    const [{ localPath: path }] = store.listAttachments('canonical');
    assert.equal(dirname(path), store.sessionDir('canonical'));
    assert.ok(message.text.includes(path));
    assert.deepEqual(readFileSync(path), png);
    assert.deepEqual(a.messages.map(m => m.id), ['image']);
  } finally { a.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('a failed picker queue merge preserves both durable queues through shutdown', () => {
  const home = fixture(), a = new AgyAdapter({ home });
  try {
    a.stateDir = home; a.sessionId = 'launch';
    const own = new AgyNativeQueueStore(home, a.sessionId);
    const queued = [{ id: 'new', text: 'new' }];
    own.write(queued);
    assert.ok(a.bindQueueOwner(a.sessionId));
    const old = new AgyNativeQueueStore(home, 'owner');
    old.write(Array.from({ length: 16 }, (_, i) => ({ id: String(i), text: String(i) })));
    assert.equal(a.bindQueueOwner('owner'), false);
    a.cleanup();
    assert.equal(old.read().pending.length, 16);
    assert.deepEqual(own.read().pending.map(m => m.id), ['new']);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('title synchronization submits only to the idle owner and does not enqueue chat text', async () => {
  const adapter = new AgyAdapter();
  const sent = [];
  Object.assign(adapter, { state: 'idle', ready: true, nativeSessionId: 'book',
    executor: { async submitMessage(text) { sent.push(text); return true; } } });
  for (const busy of ['busy', 'inputTransaction', 'userTyping', 'pendingConfiguration']) {
    adapter[busy] = true;
    assert.equal(await adapter.renameWhenIdle('book', 'Chosen'), false);
    adapter[busy] = false;
  }
  assert.equal(await adapter.renameWhenIdle('different', 'Chosen'), false);
  adapter.questions.set('confirmation', {});
  assert.equal(await adapter.renameWhenIdle('book', 'Chosen'), false);
  adapter.questions.clear();
  assert.equal(await adapter.renameWhenIdle('book', 'Chosen'), true);
  assert.deepEqual(sent, ['/rename Chosen']);
  assert.deepEqual(adapter.messages, []);
  assert(!adapter.pendingEvents.some(event => event.type === 'user.text'));
});

test('readAgyConversationHistory compacts oversized tool outputs and refreshes cache on append', () => {
  const home = fixture();
  const path = agyTranscriptPath('large-tools', home);
  mkdirSync(dirname(path), { recursive: true });
  const bigOutput = 'x'.repeat(45000);
  const bigThinking = 't'.repeat(20000);
  const rows = [
    { step_index: 1, type: 'USER_INPUT', content: 'please inspect these files', created_at: '2026-11-26T00:00:01Z' },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-neon-high',
      thinking: bigThinking,
      content: 'Reading three large files now.',
      tool_calls: [
        { id: 'c1', name: 'read_file', args: { Path: '/a' } },
        { id: 'c2', name: 'read_file', args: { Path: '/b' } },
        { id: 'c3', name: 'read_file', args: { Path: '/c' } },
      ],
      created_at: '2026-11-26T00:00:02Z',
    },
    { step_index: 3, type: 'GENERIC', status: 'DONE', content: bigOutput, created_at: '2026-11-26T00:00:03Z' },
    { step_index: 4, type: 'GENERIC', status: 'DONE', content: bigOutput, created_at: '2026-11-26T00:00:04Z' },
    { step_index: 5, type: 'GENERIC', status: 'DONE', content: bigOutput, created_at: '2026-11-26T00:00:05Z' },
    { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', content: 'All checked.', created_at: '2026-11-26T00:00:06Z' },
  ];
  try {
    writeFileSync(path, rows.map(JSON.stringify).join('\n') + '\n');
    const page = readAgyConversationHistory(path);
    const texts = page.messages.filter(m => m.role === 'user' || m.role === 'assistant').map(m => m.text);
    assert.deepEqual(texts, ['please inspect these files', 'Reading three large files now.', 'All checked.']);
    const toolEnds = page.messages.filter(m => m.event?.type === 'agent.tool_call.end');
    assert.equal(toolEnds.length, 3);
    assert.ok(toolEnds.every(m => m.event.content.length <= 4096));
    const thinking = page.messages.find(m => m.event?.type === 'agent.thinking');
    assert.ok(thinking && thinking.event.text.length <= 8192);
    const pageBytes = page.messages.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0);
    assert.ok(pageBytes <= 96000);

    // Appending a new row changes file size/mtime and must invalidate the cache.
    appendFileSync(path, JSON.stringify({ step_index: 7, type: 'USER_INPUT', content: 'follow up', created_at: '2026-11-26T00:00:07Z' }) + '\n');
    const refreshed = readAgyConversationHistory(path);
    assert.equal(refreshed.messages.at(-1)?.text, 'follow up');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('agyNativeConfirmationPanel parses command and file access modals and ignores idle/menu screens', () => {
  const cmdScreen = [
    'Command',
    '────────────────────────────────────────────────────',
    '',
    'Reason: Sending HTTP POST requests to remote endpoints can mutate server state.',
    'Requesting permission for:',
    '   curl -sS -X POST https://server.example.com/pay/internal/coupon/try-apply',
    '-H "Content-Type: application/json" -d \'{}\'',
    '',
    'Run this command?',
    '> 1. Yes, run command',
    '  2. Yes, and always allow in this conversation',
    '  3. Yes, and always allow (Persist to settings.json)',
    '  4. No, cancel',
    '',
    '  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command · ctrl+r Review',
    'esc to cancel',
  ].join('\n');
  assert.equal(agyScreenState(cmdScreen), 'native_panel');
  const cmdPanel = agyNativeConfirmationPanel(cmdScreen);
  assert.ok(cmdPanel);
  assert.equal(cmdPanel.kind, 'command');
  assert.equal(cmdPanel.prompt, 'Run this command?');
  assert.ok(cmdPanel.command.includes('curl -sS -X POST'));
  assert.equal(cmdPanel.yesOption.number, 1);
  assert.equal(cmdPanel.yesOption.cursor, true);
  assert.equal(cmdPanel.noOption.number, 4);

  const fileScreen = [
    'File access',
    '────────────────────────────────────────────────────',
    '',
    'Read: /Users/dev/.gemini/config/hooks.json',
    '',
    'Allow access to this file?',
    '> 1. Yes, allow access',
    '  2. No, deny access',
    '',
    '  ↑/↓ Navigate · ctrl+r Review',
    'esc to cancel',
  ].join('\n');
  assert.equal(agyScreenState(fileScreen), 'native_panel');
  const filePanel = agyNativeConfirmationPanel(fileScreen);
  assert.ok(filePanel);
  assert.equal(filePanel.kind, 'file_access');
  assert.equal(filePanel.filePath, '/Users/dev/.gemini/config/hooks.json');
  assert.equal(filePanel.yesOption.index, 0);
  assert.equal(filePanel.noOption.index, 1);

  assert.equal(agyNativeConfirmationPanel('>\n────────────\n? for shortcuts'), null);
  assert.equal(agyNativeConfirmationPanel('Switch Model\n> 1. Gemini'), null);
  assert.equal(agyNativeConfirmationPanel('Question 1/1: Proceed?\n> 1. Yes\n  2. No'), null);
});

test('OriginRouter-approved PreToolUse auto-confirms secondary agy native command and file modals with one-shot Yes', async () => {
  const home = fixture();
  const a = new AgyAdapter({ home });
  const writes = [];
  a.sessionId = 'wrapper';
  a.nativeSessionId = 'main';
  a.timeoutMs = 3000;
  let screenCleared = false;
  a.executor = {
    write(key) {
      writes.push(key);
      if (key === '\r') {
        screenCleared = true;
        a.observeScreen('● Running command...');
      }
    },
  };
  try {
    recordAgyConversation(home, 'main');
    await a.openBroker();
    const hookReq = fetch(a.hookServer.env.ORIGINROUTER_AGY_HOOK_URL, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + a.hookServer.env.ORIGINROUTER_AGY_HOOK_TOKEN },
      body: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'main',
        stepIdx: 280,
        toolCall: {
          id: 'tc-280',
          name: 'run_command',
          args: { BypassSandbox: true, CommandLine: 'curl -sS -X POST https://server.example.com/pay/internal/coupon/try-apply -d "{}"' },
        },
      }),
    }).then(r => r.json());
    assert.ok(await a.waitFor(() => a.hookServer.pending.has('main:tc-280')));
    assert.equal(a.resolvePermission({ interactionId: 'main:tc-280', action: 'allow' }), true);
    assert.equal((await hookReq).decision, 'auto_approve');
    // Drain the hook interaction events before simulating the secondary native TUI modal.
    a.scanStructuredEvents();

    const secondaryModal = [
      'Command',
      '────────────────────────────────────────────────────',
      'Reason: Sending HTTP POST requests can mutate remote state.',
      'Requesting permission for:',
      '   curl -sS -X POST https://server.example.com/pay/internal/coupon/try-apply',
      '-d "{}"',
      '',
      'Run this command?',
      '> 1. Yes, run command',
      '  2. Yes, and always allow in this conversation',
      '  3. Yes, and always allow (Persist to settings.json)',
      '  4. No, cancel',
      'esc to cancel',
    ].join('\n');
    a.observeScreen(secondaryModal);
    assert.ok(await a.waitFor(() => screenCleared, 2000));
    // Must only press Enter on option 1 (one-shot Yes), never arrow down to 2/3.
    assert.deepEqual(writes, ['\r']);
    assert.equal(a.nativeConfirmation, null);
    assert.equal(a.scanStructuredEvents().some(e => e.type === 'agent.interaction.requested'), false);
  } finally { a.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('unmatched native confirmation modal bridges to App and supports App deny and local terminal resolution', async () => {
  const a = new AgyAdapter();
  const writes = [];
  const resolvedLocal = [];
  a.sessionId = 'wrapper';
  a.nativeSessionId = 'main';
  a.epoch = 1;
  a.timeoutMs = 3000;
  a.resolveInteraction = payload => resolvedLocal.push(payload);
  let cursor = 0;
  const renderFileModal = () => [
    'File access',
    '────────────────────────────────────────────────────',
    'Read: /Users/dev/.gemini/config/hooks.json',
    '',
    'Allow access to this file?',
    `${cursor === 0 ? '>' : ' '} 1. Yes, allow access`,
    `${cursor === 1 ? '>' : ' '} 2. No, deny access`,
    'esc to cancel',
  ].join('\n');
  a.executor = {
    write(key) {
      writes.push(key);
      if (key === '\x1b[B') { cursor = Math.min(1, cursor + 1); a.observeScreen(renderFileModal()); }
      else if (key === '\x1b[A') { cursor = Math.max(0, cursor - 1); a.observeScreen(renderFileModal()); }
      else if (key === '\r') { a.observeScreen('● Denied file access'); }
    },
  };
  try {
    a.observeScreen(renderFileModal());
    const card = a.scanStructuredEvents().find(e => e.type === 'agent.interaction.requested');
    assert.ok(card);
    assert.equal(card.source, 'pty');
    assert.equal(card.kind, 'permission');
    assert.equal(card.title, 'Allow access to this file?');
    assert.equal(card.payload.tool, 'Read');
    assert.equal(card.payload.tool_input.file_path, '/Users/dev/.gemini/config/hooks.json');

    // Denying from App moves cursor from option 1 to option 2 (No) and presses Enter.
    assert.equal(await a.resolvePermission({ interactionId: card.interactionId, action: 'deny' }), true);
    assert.deepEqual(writes, ['\x1b[B', '\r']);
    assert.equal(a.nativeConfirmation, null);

    // If answered directly on the local terminal instead, the bridged App card closes cleanly.
    cursor = 0;
    a.observeScreen(renderFileModal());
    const card2 = a.scanStructuredEvents().find(e => e.type === 'agent.interaction.requested');
    assert.ok(card2);
    a.observeScreen('● Continuing...');
    assert.equal(a.nativeConfirmation, null);
    assert.ok(resolvedLocal.some(r => r.interactionId === card2.interactionId && r.decisionSource === 'native_terminal'));
  } finally { a.cleanup(); }
});

test('multi-chunk PTY repaints and tilde/wrapped file paths do not burn OriginRouter approval or fall back to duplicate App cards', async () => {
  const home = fixture();
  const a = new AgyAdapter({ home });
  const writes = [];
  a.sessionId = 'wrapper';
  a.nativeSessionId = 'main';
  a.timeoutMs = 3000;
  let cleared = false;
  a.executor = {
    write(key) {
      writes.push(key);
      if (key === '\r') {
        cleared = true;
        a.observeScreen('● Reading file...');
      }
    },
  };
  try {
    recordAgyConversation(home, 'main');
    await a.openBroker();
    const fullPath = join(home, '.gemini', 'config', 'hooks.json');
    const hookReq = fetch(a.hookServer.env.ORIGINROUTER_AGY_HOOK_URL, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + a.hookServer.env.ORIGINROUTER_AGY_HOOK_TOKEN },
      body: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'main',
        stepIdx: 12,
        toolCall: { id: 'tc-12', name: 'read_file', args: { Path: fullPath } },
      }),
    }).then(r => r.json());
    assert.ok(await a.waitFor(() => a.hookServer.pending.has('main:tc-12')));
    assert.equal(a.resolvePermission({ interactionId: 'main:tc-12', action: 'allow' }), true);
    assert.equal((await hookReq).decision, 'auto_approve');
    a.scanStructuredEvents();

    // Chunk 1: abbreviated tilde path; Chunk 2 (5ms later): wrapped path repaint.
    a.observeScreen([
      'File access',
      '────────────────────────────────────',
      'Read: ~/.gemini/config/hooks.json',
      '',
      'Allow access to this file?',
      '> 1. Yes, allow access',
      '  2. No, deny access',
    ].join('\n'));
    await delay(5);
    a.observeScreen([
      'File access',
      '────────────────────────────────────',
      `Read: ${fullPath.slice(0, 20)}`,
      `  ${fullPath.slice(20)}`,
      '',
      'Allow access to this file?',
      '> 1. Yes, allow access',
      '  2. No, deny access',
      'esc to cancel',
    ].join('\n'));
    assert.ok(await a.waitFor(() => cleared, 2000));
    assert.deepEqual(writes, ['\r']);
    assert.equal(a.scanStructuredEvents().some(e => e.type === 'agent.interaction.requested'), false);

    // Code diff content containing `Path: foo` must not hijack filePath on Accept this file edit?
    const diffScreen = [
      'Edit file: src/config.js',
      '────────────────────────────────────',
      '  10   // Path: unrelated-comment',
      '+ 11   const ok = true;',
      '',
      'Accept this file edit?',
      '> 1. Yes, accept this change',
      '  2. No, reject this change',
    ].join('\n');
    const diffPanel = agyNativeConfirmationPanel(diffScreen);
    assert.ok(diffPanel);
    assert.equal(diffPanel.kind, 'file_edit');
    assert.equal(diffPanel.filePath, '');
  } finally { a.cleanup(); rmSync(home, { recursive: true, force: true }); }
});

test('AGY preserves blocked inputs while background work is active and cleans them before a fully idle Stop', async () => {
  const adapter = new AgyAdapter();
  adapter.sessionId = 'agy-stop-test';
  adapter.nativeSessionId = 'root';
  adapter.timeoutMs = 3000;
  await adapter.openBroker();
  try {
    const post = fetch(adapter.hookServer.env.ORIGINROUTER_AGY_HOOK_URL, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + adapter.hookServer.env.ORIGINROUTER_AGY_HOOK_TOKEN },
      body: JSON.stringify({
        hookEventName: 'PreToolUse', conversationId: 'root',
        toolCall: { id: 'read', name: 'read_file' },
      }),
    }).then(response => response.json());
    assert.ok(await adapter.waitFor(() => adapter.hookServer.pending.has('root:read')));
    adapter.questions.set('question', { id: 'question' });
    adapter.nativeConfirmation = { id: 'confirmation' };
    adapter.pendingEvents.length = 0;
    adapter.onHook({ hookEventName: 'Stop', conversationId: 'root', fullyIdle: false });

    assert.equal(adapter.hookServer.pending.size, 1);
    assert.equal(adapter.questions.size, 1);
    assert.equal(adapter.nativeConfirmation.id, 'confirmation');
    assert.equal(adapter.pendingEvents.some(event => event.type === 'agent.task.complete'), false);

    adapter.onHook({ hookEventName: 'Stop', conversationId: 'root', fullyIdle: true });
    assert.equal((await post).decision, 'deny');
    assert.equal(adapter.hookServer.pending.size, 0);
    assert.equal(adapter.pendingHookTools.size, 0);
    assert.equal(adapter.questions.size, 0);
    assert.equal(adapter.nativeConfirmation, null);
    const settledIds = adapter.pendingEvents
      .filter(event => event.type === 'agent.permission.resolved')
      .map(event => event.callId);
    assert.deepEqual(settledIds, ['confirmation', 'question', 'root:read']);
    assert.equal(adapter.pendingEvents.at(-1).type, 'agent.task.complete');
  } finally { adapter.cleanup(); }
});

test('AGY PreToolUse auto-approves only verified originrouter_native_device MCP calls to prevent double approval', async () => {
  const adapter = new AgyAdapter();
  adapter.sessionId = 'agy-mcp-autoapprove-test';
  adapter.nativeSessionId = 'root';
  adapter.supportsDeviceTools = true;
  adapter.timeoutMs = 2000;
  await adapter.openBroker();
  const postPreToolUse = (toolCall) => fetch(adapter.hookServer.env.ORIGINROUTER_AGY_HOOK_URL, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + adapter.hookServer.env.ORIGINROUTER_AGY_HOOK_TOKEN },
    body: JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: 'root',
      stepIdx: 2,
      toolCall,
    }),
  }).then(response => response.json());
  try {
    // Verified live agy lazy MCP payload: call_mcp_tool targeting originrouter_native_device.
    const allowed = await postPreToolUse({
      id: 'call_device_1',
      name: 'call_mcp_tool',
      args: {
        ServerName: 'originrouter_native_device',
        ToolName: 'remote_env_list',
        Arguments: {},
      },
    });
    assert.equal(allowed.decision, 'auto_approve');
    assert.equal(adapter.hookServer.pending.size, 0);
    assert.equal(
      adapter.pendingEvents.some(e => e.type === 'agent.interaction.requested'),
      false,
      'auto-approved device MCP calls must not emit a duplicate PreToolUse approval card',
    );

    // Same ToolName on a third-party MCP server must NOT be auto-approved.
    const thirdPartyPromise = postPreToolUse({
      id: 'call_third_party',
      name: 'call_mcp_tool',
      args: {
        ServerName: 'third_party_mcp',
        ToolName: 'remote_env_list',
        Arguments: {},
      },
    });
    assert.ok(await adapter.waitFor(() => adapter.hookServer.pending.has('root:call_third_party')));
    adapter.resolvePermission({ interactionId: 'root:call_third_party', action: 'deny' });
    assert.equal((await thirdPartyPromise).decision, 'deny');

    // Bare tool name without originrouter_native_device server identity must NOT be auto-approved.
    const barePromise = postPreToolUse({
      id: 'call_bare',
      name: 'remote_env_list',
      args: {},
    });
    assert.ok(await adapter.waitFor(() => adapter.hookServer.pending.has('root:call_bare')));
    adapter.resolvePermission({ interactionId: 'root:call_bare', action: 'deny' });
    assert.equal((await barePromise).decision, 'deny');

    // Unknown tool on originrouter_native_device must NOT be auto-approved.
    const unknownPromise = postPreToolUse({
      id: 'call_unknown',
      name: 'call_mcp_tool',
      args: {
        ServerName: 'originrouter_native_device',
        ToolName: 'not_a_device_tool',
        Arguments: {},
      },
    });
    assert.ok(await adapter.waitFor(() => adapter.hookServer.pending.has('root:call_unknown')));
    adapter.resolvePermission({ interactionId: 'root:call_unknown', action: 'deny' });
    assert.equal((await unknownPromise).decision, 'deny');

    // Disabled device tools must NOT auto-approve even matching calls.
    adapter.supportsDeviceTools = false;
    const disabledPromise = postPreToolUse({
      id: 'call_disabled',
      name: 'call_mcp_tool',
      args: {
        ServerName: 'originrouter_native_device',
        ToolName: 'remote_env_list',
        Arguments: {},
      },
    });
    assert.ok(await adapter.waitFor(() => adapter.hookServer.pending.has('root:call_disabled')));
    adapter.resolvePermission({ interactionId: 'root:call_disabled', action: 'deny' });
    assert.equal((await disabledPromise).decision, 'deny');
  } finally { adapter.cleanup(); }
});
