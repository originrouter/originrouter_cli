import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ATTENTION_RUN_STATES,
  PUSH_EVENT_BY_STATE,
  TERMINAL_RUN_STATES,
} from "../src/collaboration/collaborationStateRules.js";
import { runViewState } from "../src/collaboration/collaborationView.js";

// The server and the App hold the same file. The checksum is what says the
// copies agree; a state changed here but not there is the drift it stops.
const CONTRACT_SHA256 = "d504b3f3715070ebc0bd81100d24ec0faabf9cd7591bafd69dbfd9eec8c1d158";
const bytes = readFileSync(new URL("../contract/collaboration_state_rules.json", import.meta.url));
const contract = JSON.parse(bytes.toString("utf8"));

test("the CLI reads the agreed state contract", () => {
  assert.equal(createHash("sha256").update(bytes).digest("hex"), CONTRACT_SHA256);
  assert.deepEqual([...TERMINAL_RUN_STATES], contract.terminal_states);
  assert.deepEqual([...ATTENTION_RUN_STATES], contract.attention_states);
  assert.deepEqual(PUSH_EVENT_BY_STATE, contract.push_event_by_state);
});

test("every terminal state projects to itself for the App", () => {
  for (const state of contract.terminal_states) assert.equal(runViewState(state).state, state);
});
