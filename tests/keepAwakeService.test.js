import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { KeepAwakeService } from "../src/runtime/keepAwakeService.js";

test("only holds a lock during work, debounces idle and releases on battery or shutdown", async (t) => {
  let activity = false;
  let ac = true;
  let clock = 0;
  let config = {};
  let kills = 0;
  const service = new KeepAwakeService({
    hasActivity: () => activity,
    command: ["mock", []],
    power: async () => ac,
    read: () => config,
    write: (next) => { config = next; },
    now: () => clock,
    spawn() {
      const child = new EventEmitter();
      child.kill = () => { kills++; child.emit("exit"); };
      return child;
    },
  });
  t.after(() => service.close());
  const settle = async () => {
    service.schedule();
    await setImmediate();
  };
  await settle();
  assert.deepEqual(service.get(), { mode: "ac_only", supported: true, active: false });
  activity = true;
  await settle();
  assert.equal(service.get().active, true);
  activity = false;
  await settle();
  clock = 5000;
  await settle();
  assert.equal(kills, 1);
  activity = true;
  await settle();
  ac = false;
  await settle();
  assert.equal(kills, 2);
  await service.set("always");
  await settle();
  assert.equal(service.get().active, true);
  assert.equal(config.agent.keepAwake.mode, "always");
  service.close();
  assert.equal(kills, 3);
});

test("an unavailable inhibitor degrades without leaving a lock", async (t) => {
  const child = new EventEmitter();
  const service = new KeepAwakeService({
    hasActivity: () => true,
    command: ["mock", []],
    read: () => ({ agent: { keepAwake: { mode: "always" } } }),
    spawn: () => child,
  });
  t.after(() => service.close());
  await setImmediate();
  child.emit("exit", 1);
  assert.deepEqual(service.get(), { mode: "always", supported: false, active: false });
});

test("a later unexpected exit is replaced while work is active", async (t) => {
  let clock = 0;
  const children = [];
  const service = new KeepAwakeService({
    hasActivity: () => true,
    command: ["mock", []],
    read: () => ({ agent: { keepAwake: { mode: "always" } } }),
    now: () => clock,
    spawn() {
      const child = new EventEmitter();
      children.push(child);
      return child;
    },
  });
  t.after(() => service.close());
  await setImmediate();
  clock = 4000;
  children[0].emit("exit", 1);
  assert.deepEqual(service.get(), { mode: "always", supported: true, active: false });
  service.schedule();
  await setImmediate();
  assert.equal(children.length, 2);
  assert.equal(service.get().active, true);
});
