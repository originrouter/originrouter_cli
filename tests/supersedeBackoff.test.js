import test from "node:test";
import assert from "node:assert/strict";

import { createSupersedeBackoff } from "../src/daemon/supersedeBackoff.js";

test("supersede backoff: silent until the first supersede close", () => {
  const backoff = createSupersedeBackoff({ random: () => 0.5 });
  assert.equal(backoff.waitMs(), 0);
  assert.equal(backoff.seriesMs, 0);
});

test("supersede backoff: series doubles and never resets", () => {
  const backoff = createSupersedeBackoff({ random: () => 0.5 });
  backoff.record();
  assert.equal(backoff.seriesMs, 1000);
  backoff.record();
  assert.equal(backoff.seriesMs, 2000);
  backoff.record();
  assert.equal(backoff.seriesMs, 4000);
  // There is no reset path at all — the series is process-lifetime state,
  // because a healthy connection in between is exactly what a ping-pong
  // looks like, and resetting on it would reopen the fight at full speed.
  backoff.record();
  assert.equal(backoff.seriesMs, 8000);
});

test("supersede backoff: wait is jittered inside half-to-full of the series", () => {
  const low = createSupersedeBackoff({ random: () => 0 });
  low.record();
  low.record();
  assert.equal(low.waitMs(), Math.round(2000 * 0.75));
  const high = createSupersedeBackoff({ random: () => 0.999999 });
  high.record();
  high.record();
  assert.equal(high.waitMs(), Math.round(2000 * (0.75 + 0.999999 * 0.5)));
});

test("supersede backoff: series caps at five minutes", () => {
  const backoff = createSupersedeBackoff({ random: () => 0.5 });
  for (let i = 0; i < 30; i++) backoff.record();
  assert.equal(backoff.seriesMs, 5 * 60 * 1000);
  const wait = backoff.waitMs();
  assert.ok(wait >= 5 * 60 * 1000 * 0.74, `wait ${wait} should track the cap`);
  assert.ok(wait <= 5 * 60 * 1000 * 1.26, `wait ${wait} should track the cap`);
});
