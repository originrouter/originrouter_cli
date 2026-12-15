import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";

import { _checkWindowsPowerShellPolicy } from "../src/commands/doctor.js";
import {
  classifyPowerShellExecutionPolicy,
  enableCurrentUserRemoteSignedPolicy,
  parsePowerShellPolicyOutput,
  readWindowsPowerShellPolicy,
  resetWindowsPowerShellPolicyCacheForTest,
} from "../src/utils/windowsPowerShellPolicy.js";

const undefinedScopes = {
  MachinePolicy: "Undefined",
  UserPolicy: "Undefined",
  Process: "Undefined",
  CurrentUser: "Undefined",
  LocalMachine: "Undefined",
};

test("parses Windows PowerShell scope and effective policy output", () => {
  for (const [effective, overrides] of [
    ["Restricted", {}],
    ["RemoteSigned", { CurrentUser: "RemoteSigned" }],
    ["Restricted", { MachinePolicy: "Restricted" }],
    ["AllSigned", { UserPolicy: "AllSigned" }],
  ]) {
    const scopes = { ...undefinedScopes, ...overrides };
    const lines = Object.entries(scopes).map(([scope, value]) => `${scope}=${value}`);
    assert.deepEqual(parsePowerShellPolicyOutput([...lines, `Effective=${effective}`, ""].join("\r\n")), { effective, scopes });
  }
  assert.deepEqual(parsePowerShellPolicyOutput("noise\ncurrentuser = remotesigned\nEffective = REMOTESIGNED\n"), {
    effective: "RemoteSigned", scopes: { CurrentUser: "RemoteSigned" },
  });
  assert.deepEqual(parsePowerShellPolicyOutput("unexpected output"), { effective: null, scopes: {} });
});

test("classifies policies and recognizes either blocking Group Policy scope", () => {
  for (const effective of ["Restricted", "AllSigned", "Undefined"]) {
    assert.deepEqual(classifyPowerShellExecutionPolicy(effective.toLowerCase()), {
      effective, scopes: {}, blocksLocalScripts: true, gpoLocked: false,
    });
  }
  for (const effective of ["RemoteSigned", "Unrestricted", "Bypass", null]) {
    assert.deepEqual(classifyPowerShellExecutionPolicy(effective), {
      effective, scopes: {}, blocksLocalScripts: false, gpoLocked: false,
    });
  }
  for (const [scope, effective] of [["MachinePolicy", "Restricted"], ["UserPolicy", "AllSigned"]]) {
    assert.deepEqual(classifyPowerShellExecutionPolicy(effective, { [scope]: effective.toLowerCase() }), {
      effective, scopes: { [scope]: effective }, blocksLocalScripts: true, gpoLocked: true,
    });
  }
  assert.equal(classifyPowerShellExecutionPolicy("RemoteSigned", { MachinePolicy: "RemoteSigned" }).gpoLocked, false);
});

test("skips unrelated hosts and lets a failed Windows probe fail open", () => {
  const skipped = { applicable: false, effective: null, scopes: {}, blocksLocalScripts: false, gpoLocked: false };
  assert.deepEqual(readWindowsPowerShellPolicy({ currentPlatform: "linux", exec: () => assert.fail("unexpected probe") }), skipped);
  if (process.platform !== "win32") assert.deepEqual(readWindowsPowerShellPolicy({ currentPlatform: "win32" }), skipped);

  const exec = () => { throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }); };
  assert.deepEqual(readWindowsPowerShellPolicy({ currentPlatform: "win32", exec }), {
    ...skipped, applicable: true, errorCode: "ETIMEDOUT",
  });
});

test("caches the default probe and refreshes it after enabling RemoteSigned", (t) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  let effective = "Restricted";
  const exec = t.mock.method(childProcess, "execFileSync", (command, args, options) => {
    assert.equal(command, "powershell.exe");
    assert.deepEqual(args.slice(0, -1), ["-NoProfile", "-NonInteractive", "-Command"]);
    if (args.at(-1).startsWith("Set-ExecutionPolicy")) {
      assert.equal(args.at(-1), "Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force");
      assert.deepEqual(options, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000, windowsHide: true });
      effective = "RemoteSigned";
      return "";
    }
    assert.equal(args.at(-1), 'Get-ExecutionPolicy -List | ForEach-Object { "$($_.Scope)=$($_.ExecutionPolicy)" }; Write-Output "Effective=$(Get-ExecutionPolicy)"');
    assert.deepEqual(options, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3_000, windowsHide: true });
    return `Effective=${effective}\r\n`;
  });
  syncBuiltinESMExports();
  Object.defineProperty(process, "platform", { value: "win32" });
  resetWindowsPowerShellPolicyCacheForTest();
  try {
    const options = { currentPlatform: "win32" };
    for (let i = 0; i < 3; i += 1) assert.equal(readWindowsPowerShellPolicy(options).effective, "Restricted");
    assert.equal(exec.mock.callCount(), 1);
    assert.deepEqual(enableCurrentUserRemoteSignedPolicy(options), {
      ok: true, policy: { applicable: true, ...classifyPowerShellExecutionPolicy("RemoteSigned") }, error: null,
    });
    assert.equal(exec.mock.callCount(), 3);
    assert.equal(readWindowsPowerShellPolicy(options).effective, "RemoteSigned");
    assert.equal(exec.mock.callCount(), 3);
  } finally {
    exec.mock.restore();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", originalPlatform);
    resetWindowsPowerShellPolicyCacheForTest();
  }
});

test("rechecks an execution policy that Group Policy prevented from changing", () => {
  const output = "MachinePolicy=Restricted\nEffective=Restricted";
  for (const stderr of [" Group Policy prevents changing this setting.\r\n", null]) {
    const commands = [];
    const exec = (_command, args) => {
      const script = args.at(-1);
      commands.push(script.split(" ")[0]);
      if (!script.startsWith("Set-ExecutionPolicy")) return output;
      if (stderr) throw Object.assign(new Error("set failed"), { stderr });
      return "";
    };
    assert.deepEqual(enableCurrentUserRemoteSignedPolicy({ currentPlatform: "win32", exec }), {
      ok: false,
      policy: { applicable: true, ...classifyPowerShellExecutionPolicy("Restricted", { MachinePolicy: "Restricted" }) },
      error: stderr?.trim() ?? null,
    });
    assert.deepEqual(commands, ["Set-ExecutionPolicy", "Get-ExecutionPolicy"]);
  }
});

test("doctor reports PowerShell scripts as pass, warn or skip", () => {
  const check = (effective, scopes) => _checkWindowsPowerShellPolicy(() => ({
    applicable: true, ...classifyPowerShellExecutionPolicy(effective, scopes),
  }));
  const name = "PowerShell scripts";
  assert.deepEqual(check("RemoteSigned"), { name, status: "pass", detail: "RemoteSigned (local scripts allowed)" });
  assert.deepEqual(check("Restricted"), {
    name, status: "warn",
    detail: "Restricted (originrouter works, but bare npm/claude/codex and PowerShell tab completion are blocked)",
    next: "Optional: run `Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned` in PowerShell, or use `originrouter claude` / `npm.cmd`.",
  });
  assert.deepEqual(check("AllSigned", { UserPolicy: "AllSigned" }), {
    name, status: "warn",
    detail: "AllSigned (managed by Windows Group Policy — originrouter works, but bare npm/claude/codex and PowerShell tab completion are blocked)",
    next: "Use `originrouter claude`, `originrouter codex`, or `.cmd` shims (`npm.cmd`, `claude.cmd`, `codex.cmd`).",
  });
  assert.deepEqual(check(null), { name, status: "skip", detail: "could not inspect PowerShell execution policy" });
});
