import assert from "node:assert/strict";
import test from "node:test";

import { LocalAgentBridgeClient } from "../src/local/localAgentBridgeClient.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";

test('agy native menus, content capabilities and usage survive daemon restart', async () => {
  const originalFetch = globalThis.fetch;
  let registry = new ExternalAgentRegistry();
  const registrations = [];
  const client = new LocalAgentBridgeClient({ stateDir: '/tmp/originrouter-agy-capability-reconnect', sessionId: 'agy-reconnect',
    onCommand() {}, endpointProvider: () => ({ baseUrl: 'http://127.0.0.1:7437', token: 'test' }) });
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body || '{}');
    if (url.endsWith('/register')) { registrations.push(body); registry.register(body); }
    if (url.endsWith('/events')) registry.appendEvent('agy-reconnect', body.event);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    client.sessionMetadata = { sessionId: 'agy-reconnect', agent: 'agy', runtime: 'agy-acp', commandMenu: [] };
    await client.connect();
    for (const event of [{ type: 'agent.commands', commands: [{ name: 'compact' }] },
      { type: 'agent.capabilities', promptCapabilities: { image: true, embeddedContext: true } },
      { type: 'agent.usage', provider: 'agy', contextUsedTokens: 42, contextWindowTokens: 1000, amountMicros: null }]) await client.sendEvent(event);
    registry = new ExternalAgentRegistry(); client.setEndpoint(null); await client.connect();
    while (client.flushingEvents) await new Promise(resolve => setTimeout(resolve, 1));
    const snapshot = registry.controlSnapshot('agy-reconnect');
    assert.equal(snapshot.commands[0].name, 'compact'); assert.equal(snapshot.promptCapabilities.image, true); assert.equal(snapshot.usage.contextUsedTokens, 42);
    assert.equal(registrations.at(-1).commandMenu[0].name, 'compact');
  } finally { await client.close(); globalThis.fetch = originalFetch; }
});

test("automatic title provenance survives bridge reconnection", async () => {
  const registrations = [];
  const originalFetch = globalThis.fetch;
  const client = new LocalAgentBridgeClient({ stateDir: "/tmp/originrouter-title-reconnect-test",
    sessionId: "title-test", onCommand: async () => {},
    endpointProvider: () => ({ baseUrl: "http://127.0.0.1:7437", token: "test" }) });
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/register")) registrations.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    client.sessionMetadata = { sessionId: "title-test", title: "Chosen", titleIsCustom: true };
    await client.update({ title: "Agent title" });
    client.setEndpoint(null);
    await client.connect();
    assert.equal(registrations.at(-1).title, "Agent title");
    assert.equal(registrations.at(-1).titleIsCustom, false);
  } finally {
    await client.close();
    globalThis.fetch = originalFetch;
  }
});

test("reconnect rehydrates the installed autonomy snapshot even after the event tail is gone", async () => {
  const originalFetch = globalThis.fetch;
  const delivered = [];
  const client = new LocalAgentBridgeClient({ stateDir: "/tmp/originrouter-autonomy-reconnect-test",
    sessionId: "audit", onCommand: async () => {},
    endpointProvider: () => ({ baseUrl: "http://127.0.0.1:7437", token: "test" }),
  });
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/events")) delivered.push(JSON.parse(options.body).event);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    await client.sendEvent({ type: "agent.autonomy.status", eventId: "installed", autonomyProfile: "ai_review",
      aiReviewPolicy: { templateId: "ait_test_template", version: 3, contentHash: "a".repeat(64) } });
    client.setEndpoint(null);
    await client.connect();
    while (client.flushingEvents) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(delivered.length, 2);
    assert.deepEqual(delivered[1].aiReviewPolicy, delivered[0].aiReviewPolicy);
  } finally { client.close(); globalThis.fetch = originalFetch; }
});

test("reconnect rehydrates the session's own model after a daemon restart", async () => {
  // The registry rebuilds the record from the register metadata, which names
  // the model the *device* is routed to — not the model the session pinned.
  // A session the reader had pinned would come back on the device route, and
  // the header would say so, until the runtime stated its model again.
  const originalFetch = globalThis.fetch;
  const delivered = [];
  const client = new LocalAgentBridgeClient({ stateDir: "/tmp/originrouter-model-reconnect-test",
    sessionId: "pinned", onCommand: async () => {},
    endpointProvider: () => ({ baseUrl: "http://127.0.0.1:7437", token: "test" }),
  });
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/events")) delivered.push(JSON.parse(options.body).event);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    await client.sendEvent({ type: "agent.model.status", eventId: "pinned-model",
      model: "deepseek-reasoner", modelProvider: "deepseek", source: "session",
      modelControl: "supported" });
    client.setEndpoint(null);
    await client.connect();
    while (client.flushingEvents) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(delivered.length, 2);
    assert.deepEqual(delivered[1], delivered[0]);
  } finally { client.close(); globalThis.fetch = originalFetch; }
});

test("a live wrapper consumes new commands after the daemon restarts", async () => {
  const originalFetch = globalThis.fetch;
  let registry = new ExternalAgentRegistry();
  registry.register({ sessionId: "restart-test", agent: "claude" });
  const applied = [];
  const client = new LocalAgentBridgeClient({
    stateDir: "/tmp/originrouter-command-epoch-test",
    sessionId: "restart-test",
    onCommand: (command) => applied.push(command.responseId),
  });
  client.endpoint = { baseUrl: "http://127.0.0.1:7437", token: "test" };
  globalThis.fetch = async (url) => new Response(JSON.stringify(
    registry.commandsAfter("restart-test", Number(new URL(url).searchParams.get("after"))),
  ), { status: 200 });
  try {
    for (let n = 0; n < 6; n++) registry.enqueueCommand("restart-test", {
      type: "agent.interaction.resolve", responseId: `before-${n}`,
    });
    await client.pollCommands();
    assert.equal(client.commandCursor, 6);
    registry = new ExternalAgentRegistry();
    registry.register({ sessionId: "restart-test", agent: "claude" });
    registry.enqueueCommand("restart-test", {
      type: "agent.interaction.resolve", responseId: "allow-after-restart",
    });
    await client.pollCommands();
    await client.pollCommands();
    assert.equal(applied.filter((id) => id === "allow-after-restart").length, 1);
    assert.equal(client.commandCursor, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("local agent command polling never applies one command twice", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  let releaseHandler;
  const handlerGate = new Promise((resolve) => {
    releaseHandler = resolve;
  });
  const applied = [];

  globalThis.fetch = async () => {
    fetchCount += 1;
    return new Response(
      JSON.stringify({
        ok: true,
        commands: [
          {
            type: "agent.message",
            commandId: "local-command-1",
            commandSequence: 1,
            message: "hello",
          },
        ],
        cursor: 1,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    const client = new LocalAgentBridgeClient({
      stateDir: "/tmp/originrouter-local-bridge-test",
      sessionId: "session-1",
      onCommand: async (command) => {
        applied.push(command.commandId);
        await handlerGate;
      },
    });
    client.endpoint = { baseUrl: "http://127.0.0.1:7437", token: "test" };

    const firstPoll = client.pollCommands();
    await Promise.resolve();
    const overlappingPoll = client.pollCommands();
    releaseHandler();
    await Promise.all([firstPoll, overlappingPoll]);
    await client.pollCommands();

    assert.equal(fetchCount, 2);
    assert.deepEqual(applied, ["local-command-1"]);
    assert.equal(client.commandCursor, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a retried message replays its receipt across a daemon restart", async () => {
  const originalFetch = globalThis.fetch;
  let streamId = "before";
  let executions = 0;
  const receipts = [];
  const messageId = "app-message";
  const client = new LocalAgentBridgeClient({
    stateDir: "/tmp/originrouter-message-retry-test", sessionId: "message-retry",
    endpointProvider: () => ({ baseUrl: "http://127.0.0.1:7437", token: "test" }),
    onCommand: async () => {
      executions++;
      await client.sendEvent({ type: "agent.message.result", messageId, accepted: true });
    },
  });
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/events")) receipts.push(JSON.parse(options.body).event);
    const commands = url.includes("/commands?after=0") ? [
      { type: "agent.message", messageId, commandSequence: 1 },
    ] : [];
    return new Response(JSON.stringify({ streamId, commands, cursor: 1 }), { status: 200 });
  };
  try {
    await client.pollCommands();
    streamId = "after";
    await client.pollCommands();
    assert.equal(executions, 1);
    assert.deepEqual(receipts.map((event) => event.messageId), [messageId, messageId]);
  } finally {
    await client.close();
    globalThis.fetch = originalFetch;
  }
});

test("conversation metadata survives a daemon outage for reconnect", async () => {
  const client = new LocalAgentBridgeClient({
    stateDir: "/tmp/originrouter-local-bridge-conversation-test",
    sessionId: "session-1",
    onCommand: async () => {},
  });
  client.closed = true;

  assert.equal(
    await client.update({
      conversationId: "claude:new-conversation",
      nativeSessionId: "new-conversation",
      transcriptPath: "/tmp/new-conversation.jsonl",
    }),
    false,
  );
  assert.equal(client.sessionMetadata.conversationId, "claude:new-conversation");
  assert.equal(client.sessionMetadata.nativeSessionId, "new-conversation");
  assert.equal(
    client.sessionMetadata.transcriptPath,
    "/tmp/new-conversation.jsonl",
  );
});

test("event outbox replays an interaction after a short daemon outage", async () => {
  const originalFetch = globalThis.fetch;
  const endpoint = { baseUrl: "http://127.0.0.1:7437", token: "test" };
  let attempts = 0;
  const delivered = [];
  globalThis.fetch = async (_url, options) => {
    attempts += 1;
    if (attempts === 1) throw new Error("daemon restarting");
    delivered.push(JSON.parse(options.body).event);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    const client = new LocalAgentBridgeClient({
      stateDir: "/tmp/originrouter-local-bridge-outbox-test",
      sessionId: "session-outbox",
    });
    client.endpoint = endpoint;
    assert.equal(await client.sendEvent({
      type: "agent.interaction.requested",
      interactionId: "permission-1",
    }), false);
    assert.equal(client.pendingEvents.length, 1);
    client.endpoint = endpoint;
    assert.equal(await client.flushEvents(), true);
    assert.deepEqual(delivered, [{
      type: "agent.interaction.requested",
      interactionId: "permission-1",
      turn_state: "waiting_input",
      turn_seq: 2,
    }]);
    await client.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reconnect restores a delivered native request, but not a finished request", async () => {
  const originalFetch = globalThis.fetch;
  const delivered = [];
  const endpoint = { baseUrl: "http://127.0.0.1:7437", token: "test" };
  globalThis.fetch = async (_url, options) => {
    if (options.body) delivered.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const client = new LocalAgentBridgeClient({
    stateDir: "/tmp/originrouter-reconnect-native-test", sessionId: "native-reconnect",
    endpointProvider: () => endpoint,
  });
  try {
    client.endpoint = endpoint;
    await client.sendEvent({ type: "agent.interaction.requested", interactionId: "pending-native", eventId: "request-native" });
    assert.equal(client.pendingEvents.length, 0);
    client.setEndpoint(null);
    await client.connect();
    // connect starts the outbox asynchronously; wait for its request to finish.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(delivered.filter((item) => item.event?.eventId === "request-native").length, 2);
    await client.sendEvent({ type: "agent.interaction.result", interactionId: "pending-native", status: "applied" });
    client.setEndpoint(null);
    await client.connect();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(delivered.filter((item) => item.event?.eventId === "request-native").length, 2);
    assert.equal(client.pendingInteractions.size, 0);
  } finally {
    await client.close();
    globalThis.fetch = originalFetch;
  }
});

test("the daemon's resolved conversation reaches the runtime", async () => {
  // The daemon's catalog may know the conversation this run belongs to: a
  // resumed conversation is the row that already holds it. The runtime has
  // to be told, or it keeps naming the attempt — and the App's rail shows
  // one conversation once per attempt.
  const originalFetch = globalThis.fetch;
  const endpoint = { baseUrl: "http://127.0.0.1:7437", token: "test" };
  globalThis.fetch = async (url) => {
    if (url.endsWith("/register")) {
      return new Response(JSON.stringify({
        session: { session_id: "resumed", conversation_id: "conversation-first" },
      }), { status: 200 });
    }
    if (url.endsWith("/update")) {
      return new Response(JSON.stringify({
        session: { session_id: "resumed", conversation_id: "conversation-first" },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const client = new LocalAgentBridgeClient({
    stateDir: "/tmp/originrouter-resolved-conversation-test", sessionId: "resumed",
    endpointProvider: () => endpoint,
  });
  try {
    await client.start({ sessionId: "resumed", conversationId: "conversation-attempt" });
    assert.equal(client.resolvedConversationId, "conversation-first");
    await client.update({ status: "running" });
    assert.equal(client.resolvedConversationId, "conversation-first");
  } finally {
    await client.close();
    globalThis.fetch = originalFetch;
  }
});

test("a daemon that names no conversation leaves the runtime's own label alone", async () => {
  const originalFetch = globalThis.fetch;
  const endpoint = { baseUrl: "http://127.0.0.1:7437", token: "test" };
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
  const client = new LocalAgentBridgeClient({
    stateDir: "/tmp/originrouter-no-resolved-conversation-test", sessionId: "plain",
    endpointProvider: () => endpoint,
  });
  try {
    await client.start({ sessionId: "plain", conversationId: "conversation-attempt" });
    assert.equal(client.resolvedConversationId, "");
  } finally {
    await client.close();
    globalThis.fetch = originalFetch;
  }
});

test("launchManagedSession posts to /agent/local/launch and forwards error codes", async () => {
  const originalFetch = globalThis.fetch;
  const endpoint = { baseUrl: "http://127.0.0.1:7437", token: "test" };
  let launchStatus = 200;
  let launchBody = { ok: true, launch: { sessionId: "claude-fresh-2", accepted: true } };
  const launchPayloads = [];
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/agent/local/launch")) {
      launchPayloads.push(JSON.parse(options.body));
      return new Response(JSON.stringify(launchBody), { status: launchStatus });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const client = new LocalAgentBridgeClient({
    stateDir: "/tmp/originrouter-managed-clear-launch-test",
    sessionId: "claude-old-1",
    endpointProvider: () => endpoint,
  });
  try {
    await client.start({ sessionId: "claude-old-1", agent: "claude" });
    const launched = await client.launchManagedSession({
      launchId: "clear-1",
      sessionId: "claude-fresh-2",
      agentType: "claude",
    });
    assert.equal(launched.sessionId, "claude-fresh-2");
    assert.equal(launchPayloads.length, 1);
    assert.equal(launchPayloads[0].launchId, "clear-1");

    launchStatus = 409;
    launchBody = { ok: false, error: "Workspace not trusted", reason: "WORKSPACE_NOT_TRUSTED" };
    await assert.rejects(
      () => client.launchManagedSession({ launchId: "clear-2", sessionId: "claude-fresh-3", agentType: "claude" }),
      (error) => error.code === "WORKSPACE_NOT_TRUSTED" && /Workspace not trusted/.test(error.message),
    );
  } finally {
    await client.close();
    globalThis.fetch = originalFetch;
  }
});

test("reconnect carries latched turnState while mid-turn and resets to idle on completion or switch", async () => {
  const originalFetch = globalThis.fetch;
  const registrations = [];
  const endpoint = { baseUrl: "http://127.0.0.1:7437", token: "test" };
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/agent/local/sessions/register")) {
      registrations.push(JSON.parse(options.body));
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const client = new LocalAgentBridgeClient({
    stateDir: "/tmp/originrouter-reconnect-turn-state-test",
    sessionId: "turn-reconnect",
    endpointProvider: () => endpoint,
  });
  try {
    await client.start({ sessionId: "turn-reconnect", agent: "agy", nativeSessionId: "native-a" });
    assert.equal(registrations.at(-1).turnState, "idle");

    await client.sendEvent({ type: "agent.task.started" });
    await client.sendEvent({ type: "agent.tool_call.start", callId: "step-280" });
    // Simulate a transient disconnect + reconnect while still blocked on a tool.
    client.setEndpoint(null);
    await client.connect();
    assert.equal(registrations.at(-1).turnState, "running");

    // Switching native conversation resets turnState before reconnecting.
    await client.update({ nativeSessionId: "native-b" });
    client.setEndpoint(null);
    await client.connect();
    assert.equal(registrations.at(-1).turnState, "idle");

    // Completing a turn returns turnState to idle on subsequent reconnects.
    await client.sendEvent({ type: "agent.task.started" });
    await client.sendEvent({ type: "agent.task.complete" });
    client.setEndpoint(null);
    await client.connect();
    assert.equal(registrations.at(-1).turnState, "idle");
  } finally {
    await client.close();
    globalThis.fetch = originalFetch;
  }
});

test("daemon reconnect after a fully idle turn replays only the device tool request", async () => {
  const originalFetch = globalThis.fetch;
  let registry = new ExternalAgentRegistry();
  const client = new LocalAgentBridgeClient({
    stateDir: "/tmp/originrouter-turn-cleanup-reconnect-test", sessionId: "turn-cleanup",
    endpointProvider: () => ({ baseUrl: "http://127.0.0.1:7437", token: "test" }),
  });
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body || "{}");
    if (url.endsWith("/register")) registry.register(body);
    if (url.endsWith("/events")) registry.appendEvent("turn-cleanup", body.event);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    client.sessionMetadata = { sessionId: "turn-cleanup", agent: "claude" };
    await client.connect();
    for (const interactionId of ["old-turn", "dta_device"]) {
      await client.sendEvent({ type: "agent.interaction.requested", interactionId, kind: "permission" });
    }
    await client.sendEvent({ type: "agent.task.complete", fullyIdle: false });
    assert.equal(client.pendingInteractions.size, 2);
    await client.sendEvent({ type: "agent.task.complete", fullyIdle: true });
    assert.deepEqual([...client.pendingInteractions.keys()], ["dta_device"]);

    registry = new ExternalAgentRegistry();
    client.setEndpoint(null);
    await client.connect();
    await client.flushEvents();
    assert.deepEqual(registry.controlSnapshot("turn-cleanup").interactions.map(item => item.interactionId), ["dta_device"]);
  } finally {
    await client.close();
    globalThis.fetch = originalFetch;
  }
});
