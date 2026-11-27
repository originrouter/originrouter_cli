import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { commandsForSession } from "../src/agent/slashCommands.js";
import { LocalAgentBridgeClient } from "../src/local/localAgentBridgeClient.js";

const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("every agent runtime advertises /quit and /exit routed to app stopSession", () => {
  const cases = [
    { agent: "claude", runtime: "claude-sdk" },
    { agent: "claude", runtime: "claude-pty" },
    { agent: "codex", runtime: "codex-app-server" },
    { agent: "codex", runtime: "codex-pty" },
    { agent: "agy", runtime: "agy-acp" },
    { agent: "agy", runtime: "agy-pty" },
  ];
  for (const config of cases) {
    const commands = commandsForSession(config);
    const quit = commands.find((entry) => entry.name === "quit");
    assert.ok(quit, `missing quit command for ${config.agent}/${config.runtime}`);
    assert.equal(
      quit.route,
      "app",
      `quit command must route to app for ${config.agent}/${config.runtime}`,
    );
    assert.ok(
      Array.isArray(quit.aliases) && quit.aliases.includes("exit"),
      `quit command must alias exit for ${config.agent}/${config.runtime}`,
    );
    assert.equal(
      quit.availableDuringTask,
      true,
      `quit command must be available during tasks for ${config.agent}/${config.runtime}`,
    );
  }
});

test("claudeSdkSession dispatches initialMessage after localAgentBridge.start with user.text receipt and emits session.exited on stop", () => {
  const source = readFileSync(
    resolve(rootDir, "src/runtime/claudeSdkSession.js"),
    "utf8",
  );
  const bridgeStartIdx = source.indexOf("localAgentBridge.start(");
  const pushInitialIdx = source.indexOf("messageQueue.push(toUserMessage(initialMessage))");
  const userReceiptIdx = source.indexOf("eventId: `local-message-${launchId}`");
  const loopIdx = source.indexOf("for await (const message of queryRef)");

  assert.ok(bridgeStartIdx > 0, "expected localAgentBridge.start");
  assert.ok(
    pushInitialIdx > bridgeStartIdx,
    "initialMessage must be pushed only after localAgentBridge.start",
  );
  assert.ok(
    userReceiptIdx > pushInitialIdx && userReceiptIdx < loopIdx,
    "initialMessage must emit deduplicatable user.text receipt before consuming queryRef",
  );

  const exitedIdx = source.indexOf('type: "session.exited"');
  const closeIdx = source.indexOf('localAgentBridge?.close(signal ? "stopped" : "completed")');
  assert.ok(
    exitedIdx > 0 && closeIdx > exitedIdx,
    "stopSession must emit session.exited to localAgentBridge before closing it",
  );
});

test("codexAppServerSession tags initialMessage receipt for dedup and emits session.exited with exitProcess on session.stop", () => {
  const source = readFileSync(
    resolve(rootDir, "src/runtime/codexAppServerSession.js"),
    "utf8",
  );
  assert.ok(
    source.includes("await sendMessage(options.initialMessage, `launch:${sessionId}`);"),
    "initialMessage must pass launch:<sessionId> so user.text carries local-message- dedup id",
  );

  const exitedIdx = source.indexOf('type: "session.exited"');
  const closeIdx = source.indexOf("await localAgentBridge?.close(");
  assert.ok(
    exitedIdx > 0 && closeIdx > exitedIdx,
    "stopSession must emit session.exited to localAgentBridge before closing it",
  );
  assert.ok(
    source.includes('await stopSession("SIGTERM", 0, { exitProcess: true });'),
    "session.stop must pass exitProcess: true so stopped codex sessions exit cleanly",
  );
});

test("agyAdapter tags emitted user.text with local-message- dedup id", () => {
  const source = readFileSync(
    resolve(rootDir, "src/adapters/agyAdapter.js"),
    "utf8",
  );
  assert.ok(
    source.includes("eventId: `local-message-${entry.id}`"),
    "agyAdapter must tag user.text with local-message-${entry.id} for history dedup",
  );
});

test("LocalAgentBridgeClient waits for in-flight flush so session.exited is never dropped before close", async () => {
  const delivered = [];
  let releaseFirstEvent;
  const firstEventHeld = new Promise((resolveHeld) => {
    releaseFirstEvent = resolveHeld;
  });
  let firstEventReached = false;
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    if (req.url?.endsWith("/register")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, session: { session_id: "sess-flush" } }));
      return;
    }
    if (req.url?.endsWith("/events")) {
      if (body.event?.type === "agent.tool_call.end" && !firstEventReached) {
        firstEventReached = true;
        await firstEventHeld;
      }
      delivered.push(body.event?.type);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url?.endsWith("/unregister")) {
      delivered.push("unregister");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, commands: [], cursor: 0 }));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  const stateDir = mkdtempSync(join(tmpdir(), "or-bridge-flush-"));
  const bridge = new LocalAgentBridgeClient({
    stateDir,
    sessionId: "sess-flush",
    onCommand: async () => true,
    pollIntervalMs: 60_000,
    endpointProvider: () => ({ baseUrl: `http://127.0.0.1:${port}`, token: "tok" }),
  });
  try {
    await bridge.start({ sessionId: "sess-flush", agent: "claude", cwd: stateDir });
    const firstSend = bridge.sendEvent({ type: "agent.tool_call.end" });
    await new Promise((r) => setTimeout(r, 30));
    const exitSend = bridge.sendEvent({ type: "session.exited", sessionId: "sess-flush" });
    releaseFirstEvent();
    await Promise.all([firstSend, exitSend]);
    await bridge.close("stopped");
    assert.deepEqual(delivered, ["agent.tool_call.end", "session.exited", "unregister"]);
  } finally {
    await bridge.close("stopped").catch(() => {});
    await new Promise((resolveClose) => server.close(resolveClose));
    rmSync(stateDir, { recursive: true, force: true });
  }
});
