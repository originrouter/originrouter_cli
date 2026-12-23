import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CollaborationStore } from "../src/collaboration/collaborationStore.js";

// Commands talk to the local daemon over HTTP. Point them at a fake daemon:
// a state directory that names a port and token, and a fetch that answers.
const home = mkdtempSync(join(tmpdir(), "or-commands-"));
process.env.ORIGINROUTER_HOME = home;
writeFileSync(join(home, "daemon.state.json"), JSON.stringify({ localApiPort: 1, localApiBindAddress: "127.0.0.1" }));
writeFileSync(join(home, "local-api.token"), "a".repeat(64));
const { handleCollaborationCommand } = await import("../src/commands/collaboration.js");

function fakeDaemon(routes) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method || "GET", path: pathname + search, body });
    const handler = routes[`${init.method || "GET"} ${pathname}`];
    if (!handler) return new Response(JSON.stringify({ code: 404, msg: `no route ${pathname}` }), { status: 404 });
    return new Response(JSON.stringify({ code: 0, data: handler({ search, body }) }), { status: 200 });
  };
  return calls;
}

async function quietly(run) {
  const log = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(" "));
  try { await run(); } finally { console.log = log; }
  return lines;
}

test("continue reads the Session and carries its Team and latest Run", async () => {
  const calls = fakeDaemon({
    "GET /collaboration/local/sessions/aws_abc": () => ({
      session: {
        workspace_session_id: "aws_abc",
        latest_run_id: "acr_latest",
        team: { participants: [{ participant_id: "lead", runtime: "codex" }] },
      },
      latest_snapshot: null,
    }),
    "POST /collaboration/local/runs": () => ({ run: { run_id: "acr_next", state: "created" } }),
    "POST /collaboration/local/runs/acr_next/start": () => ({ run: { run_id: "acr_next", state: "executing" } }),
  });
  await quietly(() => handleCollaborationCommand(["continue", "aws_abc", "Fix", "the", "tests", "--json"]));
  const create = calls.find((call) => call.method === "POST" && call.path === "/collaboration/local/runs");
  assert.deepEqual(create.body, {
    objective: "Fix the tests",
    participants: [{ participant_id: "lead", runtime: "codex" }],
    workspace_session_id: "aws_abc",
    continued_from_run_id: "acr_latest",
    session_continuation: true,
  });
  assert.equal(calls.some((call) => call.path.startsWith("/collaboration/local/runs?")), false,
    "the Session is read directly, not searched for in recent Runs");
});

test("messages pages through the messages endpoint", async () => {
  const all = Array.from({ length: 501 }, (_, index) => ({ sequence: index + 1, type: "task.progress", payload: { content: `m${index + 1}` } }));
  const calls = fakeDaemon({
    "GET /collaboration/local/runs/acr_1/messages": ({ search }) => {
      const after = Number(new URLSearchParams(search).get("after") || 0);
      return { messages: all.filter((item) => item.sequence > after).slice(0, 500) };
    },
  });
  const lines = await quietly(() => handleCollaborationCommand(["messages", "acr_1", "--json"]));
  const printed = JSON.parse(lines.join("\n"));
  assert.equal(printed.messages.length, 501);
  assert.deepEqual(calls.map((call) => call.path), [
    "/collaboration/local/runs/acr_1/messages?after=0&limit=500",
    "/collaboration/local/runs/acr_1/messages?after=500&limit=500",
  ]);
});

test("a continuation without participants still becomes an adaptive Run", () => {
  const store = new CollaborationStore({ stateDir: mkdtempSync(join(tmpdir(), "or-continue-")) });
  let routed = null;
  store.createAdaptiveRun = (input) => { routed = input; return { run_id: "acr_adaptive" }; };
  store.createRun({ objective: "Next turn", session_continuation: true, workspace_session_id: "aws_x" });
  assert.equal(routed?.workspace_session_id, "aws_x");
});
