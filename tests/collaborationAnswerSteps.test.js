import assert from "node:assert/strict";
import test from "node:test";

import {
  acceptAnswerStep,
  answerStepPrompt,
  answerSteps,
  askAnswerSteps,
  parseFormValue,
  parseQuestionAnswer,
} from "../src/commands/collaborationAnswerSteps.js";
import { attentionReplyPrompt } from "../src/commands/agentWorkspace/attentionHelpers.js";

const choose = {
  id: "q1", header: "Scope", question: "Which part?", multiple: false, allow_other: false,
  options: [{ id: "o1", label: "API" }, { id: "o2", label: "UI" }],
};
const many = { ...choose, id: "q2", multiple: true, allow_other: true };
const free = { id: "q3", question: "Anything else?", options: [] };
const secret = { id: "q4", question: "Token?", requires_local_entry: true, options: [] };

test("question answers accept numbers, ids, labels and free text where allowed", () => {
  assert.deepEqual(parseQuestionAnswer(choose, "2"), ["UI"]);
  assert.deepEqual(parseQuestionAnswer(choose, "o1"), ["API"]);
  assert.deepEqual(parseQuestionAnswer(choose, "ui"), ["UI"]);
  assert.throws(() => parseQuestionAnswer(choose, "mobile"), /Choose one of/);
  assert.throws(() => parseQuestionAnswer(choose, " "), /Enter an answer/);
  assert.deepEqual(parseQuestionAnswer(many, "1, 2, docs, 1"), ["API", "UI", "docs"]);
  assert.deepEqual(parseQuestionAnswer(free, "  ship it  "), ["ship it"]);
});

test("form values are coerced by field type and options", () => {
  assert.equal(parseFormValue({ name: "n", type: "integer", required: true }, "3"), 3);
  assert.throws(() => parseFormValue({ name: "n", type: "integer" }, "3.5"), /whole number/);
  assert.equal(parseFormValue({ name: "r", type: "number" }, "2.5"), 2.5);
  assert.equal(parseFormValue({ name: "b", type: "boolean" }, "yes"), true);
  assert.equal(parseFormValue({ name: "b", type: "boolean" }, "no"), false);
  assert.equal(parseFormValue({ name: "e", options: ["low", "high"] }, "2"), "high");
  assert.throws(() => parseFormValue({ name: "e", options: ["low", "high"] }, "mid"), /Choose one of/);
  assert.equal(parseFormValue({ name: "o", required: false }, ""), undefined);
  assert.throws(() => parseFormValue({ name: "o", label: "Owner", required: true }, ""), /Enter a value for Owner/);
});

test("sensitive questions are not part of the steps", () => {
  assert.deepEqual(answerSteps("questions", { questions: [choose, secret] }).map((step) => step.item.id), ["q1"]);
  assert.deepEqual(answerSteps("input", {}), []);
});

test("an optional form field that is skipped is left out of the values", () => {
  const steps = answerSteps("form", { form_fields: [{ name: "a", required: true }, { name: "b", required: false }] });
  let values = acceptAnswerStep(steps[0], "x", {});
  values = acceptAnswerStep(steps[1], "", values);
  assert.deepEqual(values, { a: "x" });
});

test("the prompt shows position, options and the TUI uses the current step", () => {
  const prompt = answerStepPrompt({ kind: "question", item: choose }, 0, 2);
  assert.match(prompt, /^\(1\/2\) Scope: Which part\?/);
  assert.match(prompt, /1\. API/);
  const attention = { payload: { kind: "questions", request: { questions: [choose, free] } } };
  assert.match(attentionReplyPrompt(attention, 1), /^\(2\/2\) Anything else\?/);
});

test("asking re-prompts a step after an invalid answer", async () => {
  const answers = ["mobile", "2", "docs"];
  const asked = [];
  const errors = [];
  const response = await askAnswerSteps(
    { question: async (text) => { asked.push(text); return answers.shift(); } },
    "questions",
    { questions: [choose, free] },
    { write: (line) => errors.push(line) },
  );
  assert.deepEqual(response, { answers: { q1: ["UI"], q3: ["docs"] } });
  assert.equal(asked.length, 3);
  assert.equal(errors.length, 1);
});
