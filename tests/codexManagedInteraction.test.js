import test from "node:test";
import { CodexAppServerClient } from "../src/adapters/codex/appServerClient.js";
import { createCodexServerRequestTracker } from "../src/runtime/codexAppServerPrimitives.js";
import { PendingInteractionRegistry } from "../src/runtime/pendingInteractionRegistry.js";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { codexBridgeArgs } from "../src/adapters/codex/nativeBridge.js";

import {
  codexCommandApprovalDecision,
  codexCommandApprovalPresentation,
  codexQuestions,
  codexQuestionResponse,
} from "../src/runtime/codexAppServerSession.js";

const cwd = process.cwd();
const project = resolve(cwd, "project");
assert.deepEqual(codexBridgeArgs(["--cd=project", "-c", "x=1", "--config=y=2", "resume", "--last"], cwd), {
  serverCwd: project, config: ["-c", "x=1", "--config", "y=2"],
  tui: ["--cd", project, "-c", "x=1", "--config", "y=2", "resume", "--last"],
});
for (const args of [["--worktree"], ["exec", "run"], ["--remote", "ws://localhost"], ["--unknown-option"]]) {
  assert.equal(codexBridgeArgs(args, cwd), null);
}

const params = {
  questions: [
    {
      header: "Target",
      question: "Where should this deploy?",
      options: [{ label: "Staging" }, { label: "Production" }],
    },
    {
      id: "checks",
      header: "Checks",
      question: "Which checks?",
      multiSelect: true,
      options: [{ label: "Tests" }, { label: "Analyze" }],
    },
  ],
};

const payload = codexQuestions(params);
assert.equal(payload.questions[0].id, "q1");
assert.equal(payload.questions[0].multiple, false);
assert.equal(payload.questions[0].allow_other, true);
assert.equal(payload.questions[1].multiple, true);
assert.deepEqual(
  codexQuestionResponse(params, {
    answers: { q1: ["Staging"], checks: ["Tests", "Analyze"] },
  }),
  {
    answers: {
      q1: { answers: ["Staging"] },
      checks: { answers: ["Tests", "Analyze"] },
    },
  },
);

const availableDecisions = [
  "accept",
  "acceptForSession",
  {
    acceptWithExecpolicyAmendment: {
      execpolicy_amendment: ["prefix_rule(pattern=[\"npm\", \"test\"])"],
    },
  },
  "decline",
  "cancel",
];
const approvalPresentation = codexCommandApprovalPresentation({ availableDecisions });
assert.deepEqual(approvalPresentation.approval_options, [
  { id: "decision-0", label: "Allow once" },
  { id: "decision-1", label: "Allow for this session" },
  { id: "decision-2", label: "Allow and apply the suggested command rule" },
]);
assert.equal(approvalPresentation.remember_allowed, false);
assert.equal(
  codexCommandApprovalDecision(
    { availableDecisions },
    { action: "allow", response: { approval_option: "decision-2" } },
  ),
  availableDecisions[2],
);
assert.equal(
  codexCommandApprovalDecision(
    { availableDecisions },
    { action: "deny", response: { approval_option: "decision-0" } },
  ),
  "decline",
);
assert.equal(
  codexCommandApprovalDecision({}, {
    action: "allow",
    response: { remember_for_session: true },
  }),
  "acceptForSession",
);

console.log("codex managed interaction tests ok");

test("serverRequest/resolved cancels only the corresponding managed approval", async () => {
  const results = [];
  const interactions = new PendingInteractionRegistry({ onResult: async (result) => results.push(result) });
  const requests = createCodexServerRequestTracker(interactions);
  const client = new CodexAppServerClient();
  client.onEvent((event) => {
    if (event.type === "codex.notification" && event.method === "serverRequest/resolved") {
      requests.resolve(event.params?.requestId);
    }
  });

  const question = requests.begin(7, { interactionId: "question", threadId: "parent", turnId: "turn-1" });
  const command = requests.begin(8, { interactionId: "command", threadId: "parent", turnId: "turn-1" });
  const rejected = assert.rejects(interactions.request({ interactionId: "question" }, question.signal), /aborted/);
  const remaining = interactions.request({ interactionId: "command" }, command.signal);
  void remaining.catch(() => {});

  client.handleNotification({ method: "serverRequest/resolved", params: { requestId: "7" } });
  await rejected;
  assert.equal(question.signal.aborted, true);
  assert.equal(command.signal.aborted, false);
  assert.deepEqual(results.map(({ interactionId, status, reason }) => [interactionId, status, reason]), [
    ["question", "canceled", "native_request_aborted"],
  ]);
  await interactions.cancelAll();
});

test("Codex waits before publishing completion and scopes an abort while children are active", async () => {
  const seen = [];
  let finishDelivery;
  const holdDelivery = new Promise((resolve) => { finishDelivery = resolve; });
  const interactions = new PendingInteractionRegistry({
    onResult: async (result) => {
      await holdDelivery;
      seen.push(result.interactionId);
    },
  });
  const requests = createCodexServerRequestTracker(interactions);
  for (const [id, threadId, turnId] of [
    ["root-ask", "root", "turn-root"],
    ["child-ask", "child", "turn-child"],
  ]) {
    const pending = requests.begin(id, { interactionId: id, threadId, turnId });
    void interactions.request({ interactionId: id }, pending.signal).catch(() => {});
  }
  const device = assert.rejects(interactions.request({ interactionId: "dta_device" }), /session_stopped/);
  const ended = requests.finishTurn({ threadId: "root", turnId: "turn-root", all: false, reason: "turn_aborted" });
  const aborted = ended.then(() => seen.push("agent.task.aborted"));
  assert.deepEqual(seen, []);
  assert.deepEqual(interactions.snapshot().map(({ interactionId }) => interactionId), ["child-ask", "dta_device"]);
  finishDelivery();
  await aborted;
  assert.deepEqual(seen, ["root-ask", "agent.task.aborted"]);

  await requests.finishTurn({ all: true, reason: "turn_ended" });
  seen.push("agent.task.complete");
  assert.deepEqual(seen, ["root-ask", "agent.task.aborted", "child-ask", "agent.task.complete"]);
  assert.deepEqual(interactions.snapshot().map(({ interactionId }) => interactionId), ["dta_device"]);
  await interactions.cancelAll();
  await device;
});
