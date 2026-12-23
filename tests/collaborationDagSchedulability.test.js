import assert from "node:assert/strict";
import test from "node:test";

import { adaptiveTaskCanFinish } from "../src/collaboration/collaborationRuntime.js";

const agents = {
  a: { workspace_id: "w" },
  b: { workspace_id: "w" },
  c: { workspace_id: "" },
};
const task = (task_key, state, depends_on = [], extra = {}) => ({
  task_key, state, depends_on, participant_id: "a", kind: "read_only", ...extra,
});
const finishable = (tasks) => Object.fromEntries(tasks.map((item) => [
  item.task_key, adaptiveTaskCanFinish({ agents, tasks }, item),
]));

test("a failure two hops upstream makes the downstream task unreachable", () => {
  assert.deepEqual(finishable([
    task("A", "failed"),
    task("B", "pending", ["A"]),
    task("C", "pending", ["B"]),
  ]), { A: false, B: false, C: false });
});

test("a dependency cycle is unreachable, but a task beside it is not", () => {
  assert.deepEqual(finishable([
    task("A", "pending", ["B"]),
    task("B", "pending", ["A"]),
    task("D", "pending"),
  ]), { A: false, B: false, D: true });
});

test("missing dependencies, participants and writer workspaces are unreachable", () => {
  assert.deepEqual(finishable([
    task("A", "pending", ["nope"]),
    task("B", "pending", [], { participant_id: "ghost" }),
    task("C", "pending", [], { participant_id: "c", kind: "workspace_write" }),
    task("D", "pending", [], { participant_id: "c", kind: "read_only" }),
  ]), { A: false, B: false, C: false, D: true });
});

test("blocked and paused upstream tasks still count as finishable", () => {
  assert.deepEqual(finishable([
    task("A", "blocked"),
    task("B", "paused", ["A"]),
    task("C", "pending", ["B"]),
    task("D", "completed"),
    task("E", "pending", ["D"]),
  ]), { A: true, B: true, C: true, D: true, E: true });
});
