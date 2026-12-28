import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runDoctor, runDoctorChecks } from "../src/commands/doctor.js";

test("Doctor JSON and terminal share stable check statuses with no raw credentials", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "originrouter-doctor-test-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const options = {
    stateDir, config: {}, timeoutMs: 30,
    apiBaseUrl: "http://127.0.0.1:1", suretyBaseUrl: "http://127.0.0.1:1",
  };
  const report = await runDoctorChecks(options);
  const terminal = await runDoctor(options);
  assert.ok(Number.isFinite(Date.parse(report.checked_at)));
  assert.equal(new Set(report.checks.map((check) => check.id)).size, report.checks.length);
  assert.equal(Object.values(report.summary).reduce((total, count) => total + count, 0), report.checks.length);
  assert.deepEqual(report.checks.map(({ name, status }) => ({ name, status })),
    terminal.map(({ name, status }) => ({ name, status })));
  assert.equal(report.checks.find((check) => check.id === "signin").status, "fail");
});
