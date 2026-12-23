import { readFileSync } from "node:fs";

// The Run states that end a Run, need a person, or trigger a push live in
// one file that the server, the App and this CLI each hold a copy of. Reading
// it here, rather than restating the lists, is what keeps the three from
// drifting apart again.
const CONTRACT_URL = new URL("../../contract/collaboration_state_rules.json", import.meta.url);

const STATE_NAME = /^[a-z_]+$/;

function stateSet(value, field) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`collaboration state contract is missing ${field}`);
  }
  for (const state of value) {
    if (typeof state !== "string" || !STATE_NAME.test(state)) {
      throw new Error(`collaboration state contract has an invalid ${field} entry`);
    }
  }
  return Object.freeze(new Set(value));
}

const contract = JSON.parse(readFileSync(CONTRACT_URL, "utf8"));
if (contract?.version !== 1) {
  throw new Error("collaboration state contract version is not supported");
}

export const TERMINAL_RUN_STATES = stateSet(contract.terminal_states, "terminal_states");
export const ATTENTION_RUN_STATES = stateSet(contract.attention_states, "attention_states");
export const PUSH_EVENT_BY_STATE = Object.freeze({ ...contract.push_event_by_state });

export function isTerminalRunState(state) {
  return TERMINAL_RUN_STATES.has(state);
}

// A SQL `IN (...)` list. The states are validated contract names, never
// caller input, so inlining them is safe.
export function sqlStateList(states) {
  const list = [...states];
  if (list.length === 0) throw new Error("an SQL state list cannot be empty");
  for (const state of list) {
    if (!STATE_NAME.test(state)) throw new Error("an SQL state list holds an invalid state");
  }
  return `(${list.map((state) => `'${state}'`).join(",")})`;
}
