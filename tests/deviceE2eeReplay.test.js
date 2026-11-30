import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DeviceE2eeSession } from "../src/crypto/deviceE2eeEnvelope.js";
import { ensureDeviceE2eeIdentity } from "../src/crypto/deviceE2eeIdentity.js";

// The replay/gap distinction the transports rely on: a frame the receiver
// has already opened is a duplicate of delivery, not evidence the two sides
// disagree, and isReplay must say so — while a fresh sequence, or anything
// whose binding fields differ, must not be swallowed as one.

const appDir = mkdtempSync(join(tmpdir(), "originrouter-e2ee-app-"));
const cliDir = mkdtempSync(join(tmpdir(), "originrouter-e2ee-cli-"));
try {
  const app = ensureDeviceE2eeIdentity(appDir, { deviceId: "app-device" });
  const cli = ensureDeviceE2eeIdentity(cliDir, { deviceId: "cli-device" });

  const initiator = DeviceE2eeSession.initiate({
    local: app,
    peer: cli.public_identity,
    sessionId: "e2s_replay_test",
  });
  const first = initiator.seal("agent.message", { message: "one" });
  const second = initiator.seal("agent.message", { message: "two" });
  const accepted = DeviceE2eeSession.accept({
    local: cli,
    peer: app.public_identity,
    firstEnvelope: first,
  });
  const receiver = accepted.session;

  // The first envelope is exactly what accept() opened: replaying it is a
  // duplicate, even though open() would throw on the stale sequence.
  assert.equal(receiver.isReplay(first), true);
  assert.throws(() => receiver.open(first), /sequence mismatch/);

  // The not-yet-delivered second envelope is neither a replay nor stale.
  assert.equal(receiver.isReplay(second), false);
  receiver.open(second);
  // …but once opened, it is.
  assert.equal(receiver.isReplay(second), true);

  // A frame whose binding fields differ is not a replay even with a low
  // sequence: it belongs to another session, and routing must not let the
  // answer for this one swallow it.
  const foreign = { ...first, ephemeral_public_key: "x".repeat(43) };
  assert.equal(receiver.isReplay(foreign), false);
  const wrongDirection = { ...first, direction: "response" };
  assert.equal(receiver.isReplay(wrongDirection), false);
} finally {
  rmSync(appDir, { recursive: true, force: true });
  rmSync(cliDir, { recursive: true, force: true });
}

console.log("device e2ee replay tests ok");
