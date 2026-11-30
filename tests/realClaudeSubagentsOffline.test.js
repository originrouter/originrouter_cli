import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { nativeSubagentPage, nativeSubagentOperation } from '../src/agent/nativeSubagents.js';
import { mapClaudeSdkMessage } from '../src/runtime/claudeSdkEvents.js';
import { ExternalAgentRegistry } from '../src/local/externalAgentRegistry.js';

test(
  'Claude native delegation persists child output separately from the parent stream',
  {
    skip: process.env.ORIGINROUTER_RUN_REAL_AGENT_OFFLINE_TESTS !== '1',
    timeout: 55000,
  },
  async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'or-claude-child-')));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35000);
    const stream = [];
    const server = createServer(async (req, res) => {
      if (!req.url.startsWith('/v1/messages')) {
        res.writeHead(404).end();
        return;
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const agent = (body.tools || []).find((tool) => ['Agent', 'Task'].includes(tool.name));
      const hasResult = body.messages.some(
        (m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'tool_result'),
      );
      const spawn = Boolean(
        agent && !hasResult && JSON.stringify(body.messages.at(-1)).includes('ROOT_REQUEST'),
      );
      const text = hasResult ? 'ROOT_REPLY' : 'CHILD_REPLY';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const emit = (type, fields) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
      emit('message_start', {
        message: {
          id: 'm' + Math.random().toString(36).slice(2),
          type: 'message',
          role: 'assistant',
          content: [],
          model: 'claude-sonnet-4-5-20250929',
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      });
      emit('content_block_start', {
        index: 0,
        content_block: spawn
          ? { type: 'tool_use', id: 'call_child', name: agent.name, input: {} }
          : { type: 'text', text: '' },
      });
      emit('content_block_delta', {
        index: 0,
        delta: spawn
          ? {
              type: 'input_json_delta',
              partial_json: JSON.stringify({
                description: 'Child fixture task',
                prompt: 'CHILD_REQUEST',
                subagent_type: 'reader',
              }),
            }
          : { type: 'text_delta', text },
      });
      emit('content_block_stop', { index: 0 });
      emit('message_delta', {
        delta: { stop_reason: spawn ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 2 },
      });
      emit('message_stop', {});
      res.end();
    });
    try {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const q = query({
        prompt: 'ROOT_REQUEST',
        options: {
          cwd: dir,
          settingSources: [],
          abortController: controller,
          model: 'claude-sonnet-4-5-20250929',
          agents: { reader: { description: 'Reader fixture', prompt: 'Answer with CHILD_REPLY', tools: [] } },
          tools: ['Agent'],
          allowedTools: ['Agent'],
          forwardSubagentText: true,
          persistSession: true,
          env: {
            HOME: dir,
            PATH: process.env.PATH,
            CLAUDE_CONFIG_DIR: dir,
            ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + server.address().port,
            ANTHROPIC_API_KEY: 'offline-test-key',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          },
        },
      });
      for await (const item of q) stream.push(item);
      const id = stream.find((m) => m.type === 'system' && m.subtype === 'init').session_id;
      const registry = new ExternalAgentRegistry();
      registry.register({
        agent: 'claude',
        sessionId: 'registered',
        nativeSessionId: id,
        transcriptPath: join(dir, 'projects', dir.replace(/[^a-zA-Z0-9-]/g, '-'), id + '.jsonl'),
      });
      const all = nativeSubagentPage(registry, { sessionId: 'registered' });
      assert.equal(all.agents.length, 1);
      const child = all.agents[0];
      const page = nativeSubagentPage(registry, { sessionId: 'registered', childId: child.id });
      assert.ok(page.messages.some((m) => m.text === 'CHILD_REPLY' && m.role === 'assistant'));
      assert.ok(!page.messages.some((m) => m.text === 'ROOT_REPLY'));
      await assert.rejects(
        nativeSubagentOperation(registry, {
          sessionId: 'registered',
          childId: child.id,
          operation: 'send',
          message: 'wrong',
          messageId: 'm1',
        }),
      );
      const mapped = stream
        .flatMap((m) => mapClaudeSdkMessage(m, { includeChildContent: false }))
        .filter((e) => e.type === 'agent.text');
      assert.deepEqual(
        mapped.map((e) => e.text),
        ['ROOT_REPLY'],
      );
    } finally {
      clearTimeout(timer);
      controller.abort();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
