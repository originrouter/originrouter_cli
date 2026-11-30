// Opt in with an installed Codex. All history, identity and model traffic
// belong to the temporary fixture, including the child created by Codex.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { CodexAdapter } from '../src/adapters/codexAdapter.js';
import {
  CodexAppServerClient,
  buildCodexModelProviderConfigArgs,
} from '../src/adapters/codex/appServerClient.js';
import { handleCodexSubagentInput, nativeSubagentOperation } from '../src/agent/nativeSubagents.js';
import { ExternalAgentRegistry } from '../src/local/externalAgentRegistry.js';
import { startLocalApi } from '../src/local/localApi.js';
import { LocalAgentBridgeClient } from '../src/local/localAgentBridgeClient.js';
import { ensureApiToken } from '../src/persistence/authToken.js';

import { DeviceE2eeSession } from '../src/crypto/deviceE2eeEnvelope.js';
import { ensureDeviceE2eeIdentity } from '../src/crypto/deviceE2eeIdentity.js';
import {
  deviceE2eeDirectoryHead,
  storeDeviceE2eeDirectoryCache,
} from '../src/security/deviceE2eeDirectoryCache.js';
import { DeviceE2eeRelayTransport } from '../src/security/deviceE2eeRelayTransport.js';
import { ExternalAgentRelayRouter } from '../src/daemon/externalAgentRelayRouter.js';

// Only the relay network hop is in memory. Both devices use their own keys,
// the daemon's real decrypt/dispatch path, and the native writer's receipt.
function accountRelay(dir, registry) {
  const phones = ['phone-a', 'phone-b'].map((id) =>
    ensureDeviceE2eeIdentity(join(dir, id), { deviceId: id }),
  );
  const cli = ensureDeviceE2eeIdentity(join(dir, 'cli'), { deviceId: 'cli' });
  const credential = { sessionId: 'lifecycle-fixture', accessTokens: { control: { token: 'offline' } } };
  const cache = storeDeviceE2eeDirectoryCache(
    dir,
    {
      policy: { epoch: 1, new_device_approval_required: false },
      identities: [...phones, cli].map((x) => ({ ...x.public_identity, trust_status: 'trusted' })),
    },
    { namespace: credential.sessionId },
  );
  const frames = phones.map(() => []);
  const relay = new DeviceE2eeRelayTransport({
    stateDir: dir,
    localIdentity: cli,
    controlBaseUrl: 'https://example.invalid',
    credentialProvider: async () => credential,
    relayClient: {
      send: assert.fail,
      sendEnvelope: async (frame) => {
        const index = phones.findIndex((p) => p.public_identity.device_id === frame.target_device_id);
        assert.ok(index >= 0);
        assert.equal(frame.protocol, 'e2ee-v2');
        frames[index].push(frame);
        return { accepted: true };
      },
    },
  });
  const peers = phones.map((p, i) =>
    DeviceE2eeSession.initiate({ local: p, peer: cli.public_identity, sessionId: 'e2s_lifecycle_' + i }),
  );
  const router = new ExternalAgentRelayRouter({ registry, relayClient: relay });
  return async (index, requestId, body) => {
    const session = peers[index];
    const envelope = session.seal(
      'agent.subagents.request',
      { ...body, requestId },
      { routing: { directory_head: deviceE2eeDirectoryHead(cache), request_id: requestId } },
    );
    const opened = await relay.handleInbound(envelope);
    assert.equal(await router.handle(opened), true);
    const frame = frames[index].shift();
    assert.equal(frame.type, 'agent.subagents.result');
    assert.equal(frame.routing.request_id, requestId);
    assert.ok(!JSON.stringify(frame).includes('steer only this child'));
    return session.open(frame).payload;
  };
}

// Loopback account directory and ciphertext forwarding. App and CLI use their
// production transport, directory verification and encryption implementations.
async function flutterRelay(dir, registry, token) {
  const cli = ensureDeviceE2eeIdentity(dir, { deviceId: 'flutter-cli' });
  const credential = { sessionId: 'test-account', accessTokens: { control: { token: 'offline' } } };
  const policy = { epoch: 1, new_device_approval_required: false };
  let directory, socket;
  const relay = new DeviceE2eeRelayTransport({
    stateDir: dir,
    localIdentity: cli,
    controlBaseUrl: 'https://example.invalid',
    credentialProvider: async () => credential,
    relayClient: {
      send: assert.fail,
      sendEnvelope: async (frame) => {
        assert.equal(frame.protocol, 'e2ee-v2');
        assert.equal(frame.target_device_id, 'flutter-app');
        socket.send(JSON.stringify(frame));
        return { accepted: true };
      },
    },
  });
  const router = new ExternalAgentRelayRouter({ registry, relayClient: relay });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.slice(token.length + 1);
    if (!url.pathname.startsWith('/' + token + '/')) {
      res.writeHead(403).end();
      return;
    }
    let data;
    if (path === '/app/v1/device-e2ee/identity' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const identity = { ...JSON.parse(raw), trust_status: 'trusted' };
      assert.equal(identity.device_id, 'flutter-app');
      directory = { policy, identities: [identity, { ...cli.public_identity, trust_status: 'trusted' }] };
      storeDeviceE2eeDirectoryCache(dir, directory, { namespace: credential.sessionId });
      data = { identity };
    } else if (path === '/app/v1/device-e2ee/directory') data = directory;
    else if (path === '/app/v1/agent/sessions')
      data = {
        sessions: [
          { session_id: 'registered', agent_type: 'codex', status: 'running', device_id: 'flutter-cli' },
        ],
      };
    else {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data }));
  });
  const ws = new WebSocketServer({ server, path: '/' + token + '/relay/v1/devices/flutter-app/ws' });
  ws.on('connection', (peer) => {
    socket = peer;
    peer.on('message', async (bytes) => {
      const frame = JSON.parse(bytes);
      if (frame.type === 'device.presence') return;
      assert.equal(frame.protocol, 'e2ee-v2');
      assert.equal(frame.type, 'agent.subagents.request');
      const opened = await relay.handleInbound(frame);
      peer.send(
        JSON.stringify({
          type: 'ack',
          session_id: frame.session_id,
          direction: frame.direction,
          sequence: frame.sequence,
          accepted: true,
        }),
      );
      assert.ok(await router.handle(opened));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    close: async () => {
      for (const peer of ws.clients) peer.terminate();
      await new Promise((resolve) => ws.close(resolve));
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// A protocol peer represents the TUI. This exercises the actual websocket
// proxy, including local thread selection and filtering App-owned RPC receipts.
class NativePeer {
  constructor() {
    this.seq = 0;
    this.pending = new Map();
    this.leaks = [];
  }
  async connect({ cwd, env, modelProvider }) {
    this.adapter = new CodexAdapter({
      cwd,
      nativeConfig: true,
      args: [...buildCodexModelProviderConfigArgs(modelProvider), '-c', 'features.multi_agent=true'],
    });
    await this.adapter.beforeStart({
      sessionId: 'registered',
      cwd,
      env,
      interactions: { request: assert.fail },
    });
    const launch = this.adapter.buildLaunch();
    this.socket = new WebSocket(launch.args[1], {
      headers: { Authorization: 'Bearer ' + launch.env.ORIGINROUTER_CODEX_TUI_TOKEN },
    });
    this.socket.on('message', (raw) => {
      const f = JSON.parse(raw);
      if (typeof f.id === 'string' && f.id.startsWith('or-child-')) this.leaks.push(f.id);
      const task = this.pending.get(f.id);
      if (!task || f.method) return;
      this.pending.delete(f.id);
      if (f.error) task.reject(new Error(f.error.message));
      else task.resolve(f.result);
    });
    await once(this.socket, 'open');
    await this.request('initialize', { clientInfo: { name: 'test_tui', version: '1' } });
    this.socket.send(JSON.stringify({ method: 'initialized' }));
  }
  request(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  startThread(params) {
    return this.request('thread/start', params);
  }
  startTurn(params) {
    return this.request('turn/start', params);
  }
  disconnect() {
    this.adapter?.cleanup();
  }
}

async function until(check) {
  for (let i = 0; i < 100; i++) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error('Timed out waiting for Codex');
}

for (const native of [false, true])
  test(
    'live Codex lifecycle over ' + (native ? 'native TUI bridge' : 'managed app-server'),
    {
      skip: process.env.ORIGINROUTER_RUN_REAL_AGENT_OFFLINE_TESTS !== '1',
      timeout: process.env.OR_SUBAGENT_FLUTTER_DEVICE ? 600000 : 45000,
    },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'or-native-child-'));
      const previousHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = dir;
      const client = native ? new NativePeer() : new CodexAppServerClient({ rpcTimeoutMs: 5000 });
      const registry = new ExternalAgentRegistry();
      let childRequestHeld = false;
      let release,
        api,
        bridge,
        appRelay,
        root,
        requests = 0;
      const held = new Promise((resolve) => {
        release = resolve;
      });
      const server = createServer(async (req, res) => {
        if (!req.url.endsWith('/responses')) {
          res.writeHead(404).end();
          return;
        }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw),
          n = ++requests;
        if (
          !childRequestHeld &&
          body.input?.some(
            (item) => item.role === 'user' && item.content?.some?.((part) => part.text === 'child only'),
          )
        ) {
          childRequestHeld = true;
          await held;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const emit = (event) =>
          res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
        emit({ type: 'response.created', response: { id: 'r' + n } });
        const tools = body.tools.flatMap((t) => t.tools?.map((s) => ({ ...s, namespace: t.name })) || [t]);
        const spawn = tools.find((t) => t.name === 'spawn_agent');
        const item =
          n === 1 && spawn
            ? {
                type: 'function_call',
                call_id: 'spawn',
                namespace: spawn.namespace,
                name: spawn.name,
                arguments: JSON.stringify({
                  message: 'Report progress',
                  agent_type: 'default',
                  task_name: 'reader',
                }),
              }
            : {
                type: 'message',
                role: 'assistant',
                id: 'm' + n,
                content: [{ type: 'output_text', text: 'fixture reply ' + n }],
              };
        emit({ type: 'response.output_item.done', item });
        emit({
          type: 'response.completed',
          response: { id: 'r' + n, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } },
        });
        res.end();
      });
      try {
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        await client.connect({
          cwd: dir,
          env: { HOME: dir, CODEX_HOME: dir, PATH: process.env.PATH, OPENAI_API_KEY: 'fixture' },
          configArgs: [['features.multi_agent', 'true']],
          modelProvider: {
            id: 'fixture',
            name: 'fixture',
            envKey: 'OPENAI_API_KEY',
            baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
          },
        });
        root = (
          await client.startThread({
            cwd: dir,
            model: 'gpt-5.1-codex',
            sandbox: 'read-only',
            approvalPolicy: 'on-request',
          })
        ).thread.id;
        const token = ensureApiToken(dir);
        api = await startLocalApi(
          { bindAddress: '127.0.0.1', externalAgentRegistry: registry },
          { port: 0, apiTokenPath: join(dir, 'local-api.token') },
        );
        const endpoint = { baseUrl: 'http://127.0.0.1:' + api.port, token };
        bridge = new LocalAgentBridgeClient({
          sessionId: 'registered',
          stateDir: dir,
          endpointProvider: () => endpoint,
          pollIntervalMs: 30,
          onCommand: (payload) =>
            handleCodexSubagentInput(
              native ? client.adapter.nativeBridge.request : client.request.bind(client),
              () => (native ? client.adapter.nativeThread?.id : root),
              payload,
              bridge,
            ),
        });
        assert.ok(await bridge.start({ agent: 'codex', nativeSessionId: root, supportsSubagentInput: true }));
        await client.startTurn({
          threadId: root,
          input: [{ type: 'text', text: 'Delegate a task', text_elements: [] }],
        });
        const base = { sessionId: 'registered' };
        const child = await until(
          async () => (await nativeSubagentOperation(registry, { ...base, operation: 'read' })).agents[0],
        );
        const direct = async (body) => {
          const response = await fetch(endpoint.baseUrl + '/agent/local/subagents', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const result = await response.json();
          assert.ok(response.ok, result.error);
          return result;
        };
        const send = (message, messageId) =>
          direct({
            ...base,
            operation: 'send',
            childId: child.id,
            message,
            messageId,
          });
        await until(
          async () =>
            requests >= 3 &&
            (await client.request('thread/read', { threadId: child.id })).thread.status.type === 'idle',
        );
        if (native) {
          // Native TUI opens the child. Parent ownership survives. A pending App
          // paste hitting Enter in that child must be refused before turn/start.
          await client.request('thread/resume', { threadId: child.id });
          assert.equal(client.adapter.nativeThread.id, root);
          const wrong = 'parent text must not reach this child';
          let refused;
          assert.equal(
            await client.adapter.submitRemoteMessage(
              {
                submitMessage: async () => {
                  await assert.rejects(
                    client.startTurn({
                      threadId: child.id,
                      input: [{ type: 'text', text: wrong, text_elements: [] }],
                    }),
                    /belongs to another thread/,
                  );
                  return true;
                },
              },
              wrong,
              {
                onRefusal: (r) => {
                  refused = r;
                },
              },
            ),
            false,
          );
          assert.equal(refused, 'native_not_ready');
          assert.ok(
            !(await direct({ ...base, operation: 'read', childId: child.id })).messages.some(
              (m) => m.text === wrong,
            ),
          );
          await client.request('thread/resume', { threadId: root });
        }
        const page = await nativeSubagentOperation(registry, {
          ...base,
          operation: 'read',
          childId: child.id,
        });
        assert.equal(page.agents.find((a) => a.id === child.id).canSend, true);
        assert.equal((await send('child only', 'first')).accepted, true);
        await until(async () => {
          if (!childRequestHeld) return false;
          const turns = await client.request('thread/turns/list', {
            threadId: child.id,
            limit: 1,
            sortDirection: 'desc',
            itemsView: 'notLoaded',
          });
          return turns.data?.[0]?.status === 'inProgress';
        });
        const relay = accountRelay(dir, registry);
        // Both viewers choose the same correlation ID, while only one submits.
        const [receipt, other] = await Promise.all([
          relay(0, 'same-request', {
            ...base,
            operation: 'send',
            childId: child.id,
            message: 'steer only this child',
            messageId: 'second',
          }),
          relay(1, 'same-request', { ...base, operation: 'read', childId: 'not-in-this-family' }),
        ]);
        assert.equal(receipt.accepted, true, JSON.stringify(receipt));
        assert.match(other.error, /belong/);
        release();
        await until(async () =>
          (
            await nativeSubagentOperation(registry, { ...base, operation: 'read', childId: child.id })
          ).messages.some((m) => m.text === 'child only'),
        );
        const history = async () =>
          (await direct({ ...base, operation: 'read', childId: child.id })).messages;
        await until(async () => (await history()).some((m) => m.text === 'steer only this child'));
        // A native follow-up reaches the App reader as well, including its answer.
        await until(
          async () =>
            (await client.request('thread/read', { threadId: child.id })).thread.status.type === 'idle',
        );
        await client.startTurn({
          threadId: child.id,
          input: [{ type: 'text', text: 'native child input', text_elements: [] }],
        });
        await until(async () => (await history()).some((m) => m.text === 'native child input'));
        assert.equal((await send('child only', 'first')).accepted, true);
        assert.equal((await history()).filter((m) => m.text === 'child only').length, 1);
        const viaOtherDevice = await relay(1, 'history', { ...base, operation: 'read', childId: child.id });
        for (const marker of ['child only', 'steer only this child', 'native child input']) {
          assert.equal(viaOtherDevice.messages.filter((m) => m.text === marker).length, 1);
        }
        if (!native && process.env.OR_SUBAGENT_FLUTTER_DEVICE) {
          appRelay = await flutterRelay(join(dir, 'flutter-relay'), registry, token);
          const runner = spawn(
            'flutter',
            [
              'test',
              '--no-pub',
              '-d',
              process.env.OR_SUBAGENT_FLUTTER_DEVICE,
              '--dart-define=OR_TEST_PORT=' + api.port,
              '--dart-define=OR_TEST_RELAY_PORT=' + appRelay.port,
              '--dart-define=OR_TEST_TOKEN=' + token,
              'integration_test/native_subagent_lifecycle_test.dart',
            ],
            {
              cwd:
                process.env.OR_SUBAGENT_APP_DIR ||
                fileURLToPath(new URL('../../originrouter_app/', import.meta.url)),
              stdio: 'inherit',
            },
          );
          const exit = await new Promise((resolve, reject) => {
            runner.once('error', reject);
            runner.once('exit', resolve);
          });
          assert.equal(exit, 0);
          for (const marker of ['from Flutter into this child', 'from Flutter via encrypted Bridge'])
            assert.equal((await history()).filter((m) => m.text === marker).length, 1);
        }
        const rootItems = await client.request('thread/turns/list', { threadId: root, itemsView: 'full' });
        for (const marker of [
          'child only',
          'steer only this child',
          'native child input',
          'from Flutter into this child',
          'from Flutter via encrypted Bridge',
        ])
          assert.ok(!JSON.stringify(rootItems.data).includes(marker));
        if (native) assert.deepEqual(client.leaks, []);
        await bridge.close();
        const ended = await direct({ ...base, operation: 'read', childId: child.id });
        assert.equal(ended.agents.find((a) => a.id === child.id).canSend, false);
        assert.ok(ended.messages.some((m) => m.text === 'native child input'));
        assert.equal((await send('child only', 'first')).accepted, true);
        await assert.rejects(send('after exit', 'closed'), /active|writable|unavailable/);
      } finally {
        release();
        await bridge?.close();
        await appRelay?.close();
        await api?.close();
        client.disconnect();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        if (previousHome == null) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousHome;
        await delay(100);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
