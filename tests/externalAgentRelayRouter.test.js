import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { canonicalJson } from "../src/crypto/deviceE2eeIdentity.js";
import { PROTECTED_DEVICE_MESSAGE_TYPES } from "../src/security/deviceE2eeRelayTransport.js";
import { ExternalAgentRelayRouter } from "../src/daemon/externalAgentRelayRouter.js";
import { ExternalAgentRegistry } from "../src/local/externalAgentRegistry.js";

function fixture() {
  const sent = [];
  const commands = [];
  const registry = {
    has: (sessionId) => sessionId === "session-1",
    history: () => ({ messages: [], nextCursor: null, hasMore: false }),
    controlSnapshot: () => ({ interactions: [], events: [], mode: "default" }),
    enqueueCommand: (sessionId, command) =>
      commands.push({ sessionId, command }),
  };
  const relayClient = {
    send: async (type, payload) => {
      canonicalJson(payload);
      sent.push({ type, payload });
      return { accepted: true };
    },
  };
  return {
    router: new ExternalAgentRelayRouter({ registry, relayClient }),
    sent,
    commands,
  };
}

test("a new session can subscribe early, and both Apps recover independently", async () => {
  const registry = new ExternalAgentRegistry();
  const sent = [];
  const relayClient = {
    send: async (type, payload, options) => { sent.push({ type, payload, options }); },
  };
  const router = new ExternalAgentRelayRouter({ registry, relayClient });
  const request = (device, id, extras = {}) => Object.defineProperties({
    type: "agent.control.subscribe", syncVersion: 1, sessionId: "new", sessionIds: ["new"],
    requestId: id, ...extras,
  }, {
    __originrouterSourceDeviceId: { value: device },
    __originrouterE2eeSessionId: { value: `${device}-pair` },
  });
  await router.handle(request("phone", "early"));
  assert.equal(sent[0].type, "agent.interactions.delivery");
  assert.equal(sent[0].payload.code, "session_not_registered");
  assert.equal(sent[0].options.replySessionId, "phone-pair");

  registry.register({ sessionId: "new", agent: "claude" });
  registry.register({ sessionId: "unrelated", agent: "codex" });
  registry.appendEvent("unrelated", { type: "agent.text", text: "unrelated" });
  for (let index = 0; index < 70; index++) {
    registry.appendEvent("new", { type: "agent.text", text: `response ${index}` });
  }
  await Promise.all([
    router.handle(request("phone", "first")),
    router.handle(request("desktop", "history", { type: "agent.history.request" })),
  ]);
  const first = sent.find(({ payload }) => payload.requestId === "first");
  const history = sent.find(({ payload }) => payload.requestId === "history");
  assert.equal(first.options.replySessionId, "phone-pair");
  assert.equal(history.options.replySessionId, "desktop-pair");
  assert.equal(first.payload.syncThroughSequence, 64);
  assert.equal(first.payload.syncLatestSequence, 70);
  assert.equal(first.payload.events[0].localSequence, 1);
  const streamId = first.payload.syncStreamId;
  await router.handle(request("phone", "next", { streamId, afterSequence: 64 }));
  assert.deepEqual(sent.at(-1).payload.events.map((event) => event.localSequence), [65, 66, 67, 68, 69, 70]);

  for (let index = 0; index < 500; index++) {
    registry.appendEvent("new", { type: "agent.text", text: `later ${index}` });
  }
  await router.handle(request("phone", "expired", { streamId, afterSequence: 10 }));
  assert.equal(sent.at(-1).payload.syncHistoryRequired, true);
  assert.equal(sent.at(-1).payload.events[0].localSequence, 71);
  await router.handle(request("desktop", "restarted", { streamId: "old-stream", afterSequence: 70 }));
  assert.equal(sent.at(-1).payload.syncHistoryRequired, true);
  assert.equal(sent.at(-1).options.replySessionId, "desktop-pair");
});

test("daemon returns an empty history page for a registered manual session", async () => {
  const { router, sent } = fixture();
  assert.equal(
    await router.handle({
      type: "agent.history.request",
      sessionId: "session-1",
      requestId: "history-1",
    }),
    true,
  );
  assert.deepEqual(sent, [
    {
      type: "agent.history.page",
      payload: {
        sessionId: "session-1",
        requestId: "history-1",
        messages: [],
        nextCursor: null,
        hasMore: false,
      },
    },
  ]);
});

test("daemon preserves text and tool history while removing undefined fields", async () => {
  const sent = [];
  const registry = {
    has: (sessionId) => sessionId === "session-1",
    history: () => ({
      messages: [
        {
          messageId: "assistant-1",
          role: "assistant",
          text: "done",
          optional: undefined,
        },
        {
          messageId: "tool-1",
          role: "event",
          event: {
            type: "agent.tool_call.end",
            tool: "Read",
            content: "file contents",
            omitted: undefined,
          },
        },
      ],
      nextCursor: null,
      hasMore: false,
    }),
    controlSnapshot: () => ({ interactions: [], events: [] }),
    enqueueCommand: () => {},
  };
  const relayClient = {
    send: async (type, payload) => {
      canonicalJson(payload);
      sent.push({ type, payload });
      return { accepted: true };
    },
  };
  const router = new ExternalAgentRelayRouter({ registry, relayClient });

  assert.equal(await router.handle({
    type: "agent.history.request",
    sessionId: "session-1",
    requestId: "history-rich",
  }), true);
  assert.deepEqual(sent[0], {
    type: "agent.history.page",
    payload: {
      sessionId: "session-1",
      requestId: "history-rich",
      messages: [
        { messageId: "assistant-1", role: "assistant", text: "done" },
        {
          messageId: "tool-1",
          role: "event",
          event: {
            type: "agent.tool_call.end",
            tool: "Read",
            content: "file contents",
          },
        },
      ],
      nextCursor: null,
      hasMore: false,
    },
  });
});

test("daemon reports a transcript read failure to the requesting App", async () => {
  const sent = [];
  const registry = {
    has: () => true,
    history: () => {
      throw new Error("transcript disappeared");
    },
    enqueueCommand: () => {},
  };
  const router = new ExternalAgentRelayRouter({
    registry,
    relayClient: {
      send: async (type, payload) => sent.push({ type, payload }),
    },
  });

  assert.equal(
    await router.handle({
      type: "agent.history.request",
      sessionId: "session-1",
      requestId: "history-failed",
    }),
    true,
  );
  assert.deepEqual(sent, [
    {
      type: "agent.history.delivery",
      payload: {
        sessionId: "session-1",
        requestId: "history-failed",
        accepted: false,
        retryable: false,
        code: "transcript_read_failed",
        reason: "The device could not read this conversation's history.",
      },
    },
  ]);
});

test("daemon routes App messages to the exact registered session", async () => {
  const { router, commands } = fixture();
  const message = {
    type: "agent.message",
    sessionId: "session-1",
    messageId: "message-1",
    message: "hello",
  };
  assert.equal(await router.handle(message), true);
  assert.deepEqual(commands, [{ sessionId: "session-1", command: message }]);
  assert.equal(await router.handle({ ...message, sessionId: "other" }), true);
  assert.equal(commands.length, 1);
});

test("daemon forwards full transient text and session acknowledgements", async () => {
  const { router, sent } = fixture();
  await router.forwardRegistryNotification({
    type: "event",
    sessionId: "session-1",
    payload: { type: "agent.text", eventId: "text-1", text: "done" },
  });
  await router.forwardRegistryNotification({
    type: "event",
    sessionId: "session-1",
    payload: {
      type: "agent.message.result",
      eventId: "ack-1",
      messageId: "message-1",
      accepted: true,
    },
  });
  assert.equal(sent[0].type, "agent.stream.event");
  assert.equal(sent[0].payload.event.text, "done");
  assert.equal(sent[1].type, "agent.message.result");
  assert.equal(sent[1].payload.sessionId, "session-1");
});

test("collaboration workers never enter ordinary Agent control or event relay", async () => {
  const sent = [];
  const commands = [];
  const router = new ExternalAgentRelayRouter({
    registry: {
      has: (sessionId) => sessionId === "collab-worker-1",
      enqueueCommand: (sessionId, command) => commands.push({ sessionId, command }),
    },
    relayClient: {
      send: async (type, payload) => sent.push({ type, payload }),
    },
    isCollaborationSession: (sessionId) => sessionId === "collab-worker-1",
  });
  assert.equal(await router.handle({
    type: "agent.message",
    sessionId: "collab-worker-1",
    message: "must stay in collaboration",
  }), false);
  assert.equal(await router.handle({
    type: "agent.interactions.snapshot.request",
    sessionIds: ["collab-worker-1"],
    requestId: "snapshot-1",
  }), false);
  assert.equal(await router.forwardRegistryNotification({
    type: "event",
    sessionId: "collab-worker-1",
    payload: { type: "agent.interaction.requested", interactionId: "i-1" },
  }), false);
  assert.deepEqual(commands, []);
  assert.deepEqual(sent, []);
});

test("daemon broadcasts live events to every subscribed App for a session", async () => {
  const sent = [];
  const router = new ExternalAgentRelayRouter({
    registry: {
      has: (sessionId) => sessionId === "session-1",
    },
    relayClient: {
      send: async () => {
        throw new Error("live events must use the subscriber broadcast path");
      },
      sendBroadcast: async (type, payload, options) => {
        sent.push({ type, payload, options });
        return { accepted: true };
      },
    },
  });

  await router.forwardRegistryNotification({
    type: "event",
    sessionId: "session-1",
    payload: {
      type: "agent.interaction.requested",
      interactionId: "permission-1",
      kind: "permission",
    },
  });
  await router.forwardRegistryNotification({
    type: "event",
    sessionId: "session-1",
    payload: {
      type: "agent.text",
      eventId: "text-1",
      text: "streaming",
    },
  });

  assert.deepEqual(sent, [
    {
      type: "agent.interaction.requested",
      payload: {
        type: "agent.interaction.requested",
        interactionId: "permission-1",
        kind: "permission",
        sessionId: "session-1",
      },
      options: { routeKey: "session-1" },
    },
    {
      type: "agent.stream.event",
      payload: {
        sessionId: "session-1",
        event: {
          type: "agent.text",
          eventId: "text-1",
          text: "streaming",
        },
      },
      options: { routeKey: "session-1" },
    },
  ]);
});

test("daemon broadcasts a losing interaction conflict to all subscribed Apps", async () => {
  const sent = [];
  const commands = [];
  const router = new ExternalAgentRelayRouter({
    registry: {
      has: (sessionId) => sessionId === "session-1",
      enqueueCommand: (sessionId, command) => commands.push({ sessionId, command }),
    },
    relayClient: {
      send: async () => {
        throw new Error("live conflicts must use the subscriber broadcast path");
      },
      sendBroadcast: async (type, payload, options) => {
        sent.push({ type, payload });
        assert.deepEqual(options, { routeKey: "session-1" });
        return { accepted: true };
      },
    },
  });

  const inbound = {
    type: "agent.interaction.resolve",
    sessionId: "session-1",
    interactionId: "permission-1",
    action: "allow",
    responseId: "response-b",
  };
  assert.equal(await router.handle(inbound), true);
  assert.equal(commands[0].command.responseId, "response-b");

  await router.forwardRegistryNotification({
    type: "event",
    sessionId: "session-1",
    payload: {
      type: "agent.interaction.result",
      interactionId: "permission-1",
      responseId: "response-b",
      status: "conflict",
      reason: "interaction_already_claimed",
    },
  });
  assert.deepEqual(sent, [{
    type: "agent.interaction.result",
    payload: {
      type: "agent.interaction.result",
      interactionId: "permission-1",
      responseId: "response-b",
      status: "conflict",
      reason: "interaction_already_claimed",
      sessionId: "session-1",
    },
  }]);
});

test("remote collaboration events retain a target after E2EE reconnects", async () => {
  const { sent, commands } = fixture();
  const registry = {
    has: (sessionId) => sessionId === "session-1",
    history: () => ({ messages: [], nextCursor: null, hasMore: false }),
    controlSnapshot: () => ({ interactions: [], events: [], mode: "default" }),
    enqueueCommand: (sessionId, command) =>
      commands.push({ sessionId, command }),
  };
  const router = new ExternalAgentRelayRouter({
    registry,
    relayClient: {
      send: async (type, payload) => {
        sent.push({ type, payload });
        return { accepted: true };
      },
    },
    targetDeviceForSession: (sessionId) =>
      sessionId === "session-1" ? "coordinator-device" : "",
  });
  await router.forwardRegistryNotification({
    type: "event",
    sessionId: "session-1",
    payload: { type: "agent.text", eventId: "remote-text", text: "progress" },
  });
  assert.equal(sent[0].payload.targetDeviceId, "coordinator-device");
  assert.equal(sent[0].payload.event.text, "progress");
});

test("targeted collaboration events are not broadcast to unrelated Apps", async () => {
  const sent = [];
  const router = new ExternalAgentRelayRouter({
    registry: {
      has: () => true,
    },
    targetDeviceForSession: () => "coordinator-device",
    relayClient: {
      send: async (type, payload) => {
        sent.push({ type, payload });
        return { accepted: true };
      },
      sendBroadcast: async () => {
        throw new Error("targeted collaboration events must not broadcast");
      },
    },
  });

  await router.forwardRegistryNotification({
    type: "event",
    sessionId: "session-1",
    payload: { type: "agent.text", eventId: "targeted-1", text: "private" },
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.targetDeviceId, "coordinator-device");
});

test("targeted collaboration events also reach subscribed Apps that can control the session", async () => {
  const sent = [];
  const router = new ExternalAgentRelayRouter({
    registry: { has: () => true },
    targetDeviceForSession: () => "coordinator-device",
    relayClient: {
      send: async () => {
        throw new Error("the targeted subscriber path must be used");
      },
      sendTargetedAndSubscribers: async (type, payload, options) => {
        sent.push({ type, payload, options });
        return { accepted: true };
      },
      sendBroadcast: async () => {
        throw new Error("targeted collaboration events must not use broadcast-only routing");
      },
    },
  });

  await router.forwardRegistryNotification({
    type: "event",
    sessionId: "session-1",
    payload: { type: "agent.text", eventId: "targeted-subscribed", text: "shared" },
  });
  assert.deepEqual(sent, [{
    type: "agent.stream.event",
    payload: {
      sessionId: "session-1",
      targetDeviceId: "coordinator-device",
      event: { type: "agent.text", eventId: "targeted-subscribed", text: "shared" },
    },
    options: { targetDeviceId: "coordinator-device", routeKey: "session-1" },
  }]);
});

test("daemon removes undefined fields before protected E2EE serialization", async () => {
  const { router, sent } = fixture();
  await router.forwardRegistryNotification({
    type: "event",
    sessionId: "session-1",
    payload: {
      type: "agent.text",
      eventId: "text-undefined",
      text: "complete",
      optional: undefined,
      metadata: { safe: true, omitted: undefined },
      blocks: [undefined, { text: "kept", omitted: undefined }],
    },
  });
  assert.deepEqual(sent[0].payload, {
    sessionId: "session-1",
    event: {
      type: "agent.text",
      eventId: "text-undefined",
      text: "complete",
      metadata: { safe: true },
      blocks: [null, { text: "kept" }],
    },
  });
});

test("daemon forwards finite decimal Agent metrics through E2EE serialization", async () => {
  const { router, sent } = fixture();
  await router.forwardRegistryNotification({
    type: "event",
    sessionId: "session-1",
    payload: {
      type: "agent.usage",
      eventId: "usage-decimal",
      costUsd: 0.0125,
      elapsedSeconds: 1.75,
    },
  });
  assert.equal(sent[0].payload.event.costUsd, 0.0125);
  assert.equal(sent[0].payload.event.elapsedSeconds, 1.75);
});

test("canonical E2EE JSON still rejects non-finite numbers", () => {
  assert.throws(() => canonicalJson({ value: Number.NaN }), /unsupported canonical JSON value/);
  assert.throws(() => canonicalJson({ value: Number.POSITIVE_INFINITY }), /unsupported canonical JSON value/);
});

test("a subscribe answers every session's snapshot without serializing the sends", async () => {
  // One subscribe names every session the App knows about. Each snapshot used
  // to be awaited before the next was issued, so a wide registry spent the sum
  // of every round trip in the handler and the App repainted once per session.
  // The sends are independent, so they must be in flight together.
  const sent = [];
  let inFlight = 0;
  let peakInFlight = 0;
  const sessionIds = Array.from({ length: 6 }, (_, index) => `session-${index}`);
  const registry = {
    has: (sessionId) => sessionIds.includes(sessionId),
    controlSnapshot: (sessionId) => ({ interactions: [], events: [], mode: "default", sessionId }),
    enqueueCommand: () => {},
  };
  const relayClient = {
    send: async (type, payload) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      sent.push({ type, payload });
      inFlight -= 1;
      return { accepted: true };
    },
  };
  const router = new ExternalAgentRelayRouter({ registry, relayClient });

  assert.equal(
    await router.handle({
      type: "agent.interactions.snapshot.request",
      sessionIds,
      requestId: "snapshot-1",
    }),
    true,
  );
  assert.equal(sent.length, sessionIds.length, "every session must be answered");
  assert.equal(
    peakInFlight,
    sessionIds.length,
    "the snapshots must overlap rather than run one after another",
  );
});

test("one failed snapshot does not suppress the rest", async () => {
  // A snapshot is self-contained: a registry that throws for one session must
  // not cost the App the snapshots of every other session in the same subscribe.
  const sent = [];
  const sessionIds = ["ok-1", "boom", "ok-2"];
  const registry = {
    has: (sessionId) => sessionIds.includes(sessionId),
    controlSnapshot: (sessionId) => {
      if (sessionId === "boom") throw new Error("snapshot exploded");
      return { interactions: [], events: [], mode: "default", sessionId };
    },
    enqueueCommand: () => {},
  };
  const relayClient = {
    send: async (type, payload) => {
      sent.push({ type, payload });
      return { accepted: true };
    },
  };
  const router = new ExternalAgentRelayRouter({ registry, relayClient });

  assert.equal(
    await router.handle({
      type: "agent.interactions.snapshot.request",
      sessionIds,
      requestId: "snapshot-2",
    }),
    true,
  );
  assert.deepEqual(
    sent.map((item) => item.payload.sessionId),
    ["ok-1", "ok-2"],
    "the healthy sessions must still be answered",
  );
});

test("a history request for a session the daemon has not registered is answered", async () => {
  // The wrapper announces a session to the account a moment before it
  // registers with its daemon. The App that asks in that moment used to get
  // nothing at all and waited out its whole history deadline.
  const { router, sent } = fixture();
  assert.equal(
    await router.handle({
      type: "agent.history.request",
      sessionId: "session-not-yet",
      requestId: "history-early",
    }),
    true,
  );
  assert.deepEqual(sent, [
    {
      type: "agent.history.delivery",
      payload: {
        sessionId: "session-not-yet",
        requestId: "history-early",
        accepted: false,
        retryable: true,
        code: "session_not_registered",
        reason: "The session is not registered on this device yet.",
      },
    },
  ]);
});

test("an unregistered session's other frames still fall through to the session manager", async () => {
  const { router, sent, commands } = fixture();
  assert.equal(
    await router.handle({ type: "agent.message", sessionId: "session-not-yet", message: "hi" }),
    false,
  );
  assert.deepEqual(sent, []);
  assert.deepEqual(commands, []);
});

test("message and approval refusals keep their IDs and go to the originating App", async () => {
  const registry = new ExternalAgentRegistry();
  registry.register({ sessionId: "ended", agent: "claude" });
  registry.unregister("ended");
  const sent = [];
  const router = new ExternalAgentRelayRouter({
    registry, relayClient: { send: async (type, payload, route) => sent.push({ type, payload, route }) },
  });
  for (const sessionId of ["ended", "missing"]) {
    for (const payload of [
      { type: "agent.message", sessionId, messageId: "message-1" },
      { type: "agent.interaction.resolve", sessionId, interactionId: "approval-1", responseId: "response-1" },
    ]) {
      await router.handle(Object.defineProperties(payload, {
        __originrouterSourceDeviceId: { value: "phone" },
        __originrouterE2eeSessionId: { value: "phone-pair" },
      }));
    }
  }
  for (const [index, result] of sent.entries()) {
    assert.equal(result.payload.accepted, false);
    assert.equal(result.payload.code, index < 2 ? "session_detached" : "session_not_registered");
    assert.equal(result.payload.targetDeviceId, "phone");
    assert.equal(result.route.replySessionId, "phone-pair");
    if (index % 2 === 0) {
      assert.equal(result.type, "agent.message.result");
      assert.equal(result.payload.messageId, "message-1");
    } else {
      assert.equal(result.type, "agent.interaction.result");
      assert.equal(result.payload.responseId, "response-1");
      assert.equal(result.payload.interactionId, "approval-1");
      assert.equal(result.payload.deliveryRejected, true);
    }
  }
  assert.equal(sent.length, 4);
});

test("a command for a run whose process is gone gets a terminal answer", async () => {
  // The registry keeps knowing a session after its process ends so its
  // transcript stays answerable. A command queued onto that row has no
  // wrapper to drain it — before the row was deleted outright the command
  // simply vanished; now the App hears the refusal.
  const sent = [];
  const commands = [];
  const router = new ExternalAgentRelayRouter({
    registry: {
      has: () => true,
      sessionFacts: () => ({ status: "stopped", attached: false }),
      enqueueCommand: (sessionId, command) => commands.push({ sessionId, command }),
    },
    relayClient: {
      send: async (type, payload) => sent.push({ type, payload }),
    },
  });
  assert.equal(
    await router.handle({
      type: "agent.message",
      sessionId: "dead-1",
      requestId: "req-dead-1",
      message: "still there?",
    }),
    true,
  );
  assert.deepEqual(commands, []);
  assert.deepEqual(sent, [
    {
      type: "agent.control.delivery",
      payload: {
        sessionId: "dead-1",
        requestId: "req-dead-1",
        accepted: false,
        retryable: false,
        code: "session_detached",
        reason: "The session is not running on this device.",
      },
    },
  ]);
});

test("a live session holding a pending approval still takes its resolve", async () => {
  // `waiting_approval` is the public status of a live process waiting on its
  // user — refusing its `agent.interaction.resolve` because the status is
  // not literally `running` deadlocks the approval the command exists to
  // answer. Attachment is the gate; the waiting states are not detachment.
  const commands = [];
  const router = new ExternalAgentRelayRouter({
    registry: {
      has: () => true,
      sessionFacts: () => ({ status: "waiting_approval", attached: true }),
      enqueueCommand: (sessionId, command) => commands.push({ sessionId, command }),
    },
    relayClient: {
      send: async () => {
        throw new Error("a waiting session is alive; no refusal is owed");
      },
    },
  });
  assert.equal(
    await router.handle({
      type: "agent.interaction.resolve",
      sessionId: "waiting-1",
      interactionId: "approval-1",
      action: "allow",
    }),
    true,
  );
  assert.equal(commands.length, 1);
});

test("a run inside its re-attach window still queues commands", async () => {
  // A daemon restart leaves a live wrapper detached for the seconds it needs
  // to re-register. Dropping a user's message on that race is worse than
  // holding it, so a `running` row queues whether or not it has re-attached.
  const commands = [];
  const router = new ExternalAgentRelayRouter({
    registry: {
      has: () => true,
      sessionFacts: () => ({ status: "running", attached: false }),
      enqueueCommand: (sessionId, command) => commands.push({ sessionId, command }),
    },
    relayClient: {
      send: async () => {
        throw new Error("no delivery is owed while the run is live");
      },
    },
  });
  assert.equal(
    await router.handle({
      type: "agent.message",
      sessionId: "grace-1",
      message: "hold this",
    }),
    true,
  );
  assert.equal(commands.length, 1);
});

test("a command that went stale between the check and the write still answers", async () => {
  // `expireStale` can retire a row after `sessionFacts` read it. The enqueue
  // then throws, and an uncaught throw is exactly the silent drop the
  // delivery answers instead of.
  const sent = [];
  const router = new ExternalAgentRelayRouter({
    registry: {
      has: () => true,
      sessionFacts: () => ({ status: "running", attached: true }),
      enqueueCommand: () => {
        const error = new Error("local agent session is not active");
        error.code = "SESSION_NOT_ACTIVE";
        throw error;
      },
    },
    relayClient: {
      send: async (type, payload) => sent.push({ type, payload }),
    },
  });
  assert.equal(
    await router.handle({ type: "agent.message", sessionId: "stale-1", message: "hi" }),
    true,
  );
  assert.equal(sent[0].payload.code, "session_detached");
});

test("every *.delivery reply the daemon emits is on the protected route", async () => {
  // A delivery is a reply: it carries no targetDeviceId and can only ride the
  // pairwise E2EE session its request arrived on. Miss the protected set and
  // the message falls onto the plaintext fallback, which has no route for a
  // targetless reply — the App hears nothing and the refusal exists only in
  // the daemon's logs. `agent.control.delivery` shipped exactly that way.
  // The relay does not whitelist types, so nothing but this test can notice.
  const src = await fs.readdir("src", { recursive: true });
  const sentTypes = new Set();
  for (const name of src) {
    if (!String(name).endsWith(".js")) continue;
    const text = await fs.readFile(path.join("src", String(name)), "utf8");
    for (const match of text.matchAll(/(?:\.send(?:Acknowledged)?|\breply)\("([^"]+\.delivery)"/g)) {
      sentTypes.add(match[1]);
    }
  }
  assert.ok(sentTypes.size > 0, "the scan found no *.delivery sends — check the pattern");
  for (const type of sentTypes) {
    assert.ok(
      PROTECTED_DEVICE_MESSAGE_TYPES.has(type),
      `${type} is sent but not protected — it will be dropped as a targetless plaintext reply`,
    );
  }
});

test("presence forwarding preserves clean exitStatus on unregister, omits it on stale expire, and sends live status on attach", async () => {
  const sent = [];
  const registry = new ExternalAgentRegistry();
  const router = new ExternalAgentRelayRouter({
    registry,
    relayClient: {
      send: async (type, payload) => sent.push({ type, payload }),
    },
  });
  registry.register({
    sessionId: "presence-1",
    conversationId: "conv-p1",
    agent: "claude",
    title: "Test",
    deviceId: "dev-1",
    deviceName: "Mac",
    cwd: "/tmp",
  });
  await router.forwardRegistryNotification({
    type: "registered",
    sessionId: "presence-1",
    payload: { status: "running" },
  });
  assert.equal(sent.at(-1).type, "agent.session.presence");
  assert.equal(sent.at(-1).payload.attached, true);
  assert.equal(sent.at(-1).payload.status, "running");
  assert.ok(sent.at(-1).payload.attachedAt);

  // Stale expire (`updated` with attached: false) must NOT carry exitStatus
  // so the server marks it `Session disconnected`.
  await router.forwardRegistryNotification({
    type: "updated",
    sessionId: "presence-1",
    payload: { status: "stopped", attached: false, detachedAt: "2026-12-08T00:00:00.000Z" },
  });
  assert.equal(sent.at(-1).payload.attached, false);
  assert.equal(sent.at(-1).payload.exitStatus, undefined);

  // Clean unregister (`unregistered`) carries exitStatus so a fast WS detach
  // records the clean terminal status instead of `Session disconnected`.
  registry.unregister("presence-1", { status: "completed" });
  await router.forwardRegistryNotification({
    type: "unregistered",
    sessionId: "presence-1",
    payload: { status: "completed", attached: false, detachedAt: "2026-12-08T00:01:00.000Z" },
  });
  assert.equal(sent.at(-1).payload.attached, false);
  assert.equal(sent.at(-1).payload.exitStatus, "completed");

  // Catalog-only detach (session not in registry) still emits detach frame.
  const sentCatalog = await router.forwardAttachment(
    { sessionId: "evicted-sess-1" },
    { attached: false, detachedAt: "2026-12-08T00:02:00.000Z" },
  );
  assert.equal(sentCatalog, true);
  assert.equal(sent.at(-1).payload.sessionId, "evicted-sess-1");
  assert.equal(sent.at(-1).payload.attached, false);
});

test("encrypted history body replies keep the request ID and requesting device session", async () => {
  const registry = new ExternalAgentRegistry(), sent = [];
  const router = new ExternalAgentRelayRouter({ registry,
    relayClient: { send: async (type, payload, options) => sent.push({ type, payload, options }) } });
  const { mkdtemp, writeFile, rm } = fs;
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(path.join(tmpdir(), "relay-history-"));
  try {
    const text = "汉".repeat(52000), transcriptPath = path.join(dir, "native.jsonl");
    await writeFile(transcriptPath, JSON.stringify({ type: "assistant", uuid: "reply", message: { content: text } }));
    registry.register({ sessionId: "owner", agent: "claude", transcriptPath });
    registry.unregister("owner", { status: "stopped" });
    const request = { type: "agent.history.request", historyVersion: 2, sessionId: "owner",
      __originrouterSourceDeviceId: "phone", __originrouterE2eeSessionId: "pair" };
    await router.handle({ ...request, requestId: "page" });
    const bodyRef = sent[0].payload.messages[0].bodyRef;
    await router.handle({ ...request, requestId: "part", body: { ...bodyRef, offset: 0 } });
    assert.equal(sent[1].payload.bodyChunk.sha256, bodyRef.sha256);
    assert.equal(sent[1].payload.requestId, "part");
    assert.equal(sent[1].payload.targetDeviceId, "phone");
    assert.equal(sent[1].options.replySessionId, "pair");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("history navigation replies keep request IDs and device routing on the existing history channel", async t => {
  const { tmpdir } = await import("node:os");
  const dir = await fs.mkdtemp(path.join(tmpdir(), "relay-history-navigation-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const transcriptPath = path.join(dir, "native.jsonl");
  const registry = new ExternalAgentRegistry();
  const sent = [];
  const router = new ExternalAgentRelayRouter({
    registry, relayClient: { send: async (type, payload, options) => sent.push({ type, payload, options }) },
  });
  registry.register({ sessionId: "live", agent: "claude", transcriptPath });
  const request = (requestId, extra) => router.handle({
    type: "agent.history.request", historyVersion: 2, sessionId: "live", requestId,
    __originrouterSourceDeviceId: "phone", __originrouterE2eeSessionId: "pair", ...extra,
  });
  await request("outline-empty", { outline: {} });
  assert.equal(sent[0].type, "agent.history.page");
  assert.equal(sent[0].payload.outline.totalTurns, 0);
  await fs.writeFile(transcriptPath, [1, 2].map(i => JSON.stringify({
    type: "user", uuid: "turn-" + i, message: { content: "question " + i },
  })).join("\n"));
  await Promise.all([
    request("outline-1", { outline: {} }),
    request("jump-1", { aroundMessageId: "claude_turn-1_user_0", aroundIndex: 0, limit: 1 }),
    request("newer-1", { afterCursor: "1" }),
  ]);
  const replies = new Map(sent.map(reply => [reply.payload.requestId, reply]));
  for (const reply of replies.values()) {
    assert.equal(reply.type, "agent.history.page");
    assert.equal(reply.options.replySessionId, "pair");
    assert.equal(reply.payload.targetDeviceId, "phone");
  }
  assert.equal(replies.get("outline-1").payload.outline.totalTurns, 2);
  assert.equal(replies.get("jump-1").payload.anchorFound, true);
  assert.equal(replies.get("jump-1").payload.afterCursor, "1");
  assert.equal(replies.get("newer-1").payload.hasNewer, false);
  assert.equal(replies.get("newer-1").payload.messages[0].messageId, "claude_turn-2_user_0");
});
