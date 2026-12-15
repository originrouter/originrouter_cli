import assert from "node:assert/strict";
import test from "node:test";
import {
  readProcessStartEpochs, readProcessStartEpochsAsync, resetProcessLivenessCacheForTest,
} from "../src/local/processLiveness.js";

test("Windows process start queries cache live PIDs, refresh expiry, and forget exited PIDs", () => {
  resetProcessLivenessCacheForTest();
  let now = 10_000;
  let calls = 0;
  const alive = new Set([42, 43]);
  const options = {
    platform: "win32",
    now: () => now,
    isPidAlive: (pid) => alive.has(pid),
    exec(command, args) {
      assert.equal(command, "powershell.exe");
      calls += 1;
      return [42, 43].filter((pid) => args.at(-1).includes("ProcessId=" + pid))
        .map((pid) => pid + " " + (now - 42)).join("\n");
    },
  };
  assert.equal(readProcessStartEpochs([42], options).get(42), 9_958);
  now += 1_000;
  assert.equal(readProcessStartEpochs([42], options).get(42), 9_958);
  assert.equal(calls, 1);
  assert.deepEqual([...readProcessStartEpochs([42, 43], options)], [[42, 9_958], [43, 10_958]]);
  assert.equal(calls, 2);
  now += 4_000;
  assert.equal(readProcessStartEpochs([42], options).get(42), 14_958);
  assert.equal(calls, 3);
  alive.delete(42);
  assert.equal(readProcessStartEpochs([42], options).size, 0);
  assert.equal(calls, 3);
  alive.add(42);
  now += 100;
  assert.equal(readProcessStartEpochs([42], options).get(42), 15_058);
  assert.equal(calls, 4);
});

test("asynchronous Windows queries yield and populate the shared cache", async () => {
  resetProcessLivenessCacheForTest();
  const options = { platform: "win32", now: () => 1000, isPidAlive: () => true };
  const starts = await readProcessStartEpochsAsync([42], {
    ...options,
    execAsync: async (command, args) => {
      assert.equal(command, "powershell.exe");
      assert.match(args.at(-1), /Get-CimInstance Win32_Process/);
      await new Promise((resolve) => setImmediate(resolve));
      return { stdout: "42 900\r\n" };
    },
  });
  assert.equal(starts.get(42), 900);
  assert.equal(readProcessStartEpochs([42], {
    ...options, exec: () => assert.fail("shared cache should satisfy the request"),
  }).get(42), 900);
});
