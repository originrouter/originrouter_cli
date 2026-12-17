import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import {
  AGENT_INSTALLERS,
  installerEnvironment,
  refreshAgentPath,
} from "../src/commands/setup.js";

test("Claude and Codex use npm installers on every supported platform", () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    assert.deepEqual(
      {
        kind: AGENT_INSTALLERS.claude[platform].kind,
        packageName: AGENT_INSTALLERS.claude[platform].packageName,
      },
      { kind: "npm", packageName: "@anthropic-ai/claude-code" },
    );
    assert.deepEqual(
      {
        kind: AGENT_INSTALLERS.codex[platform].kind,
        packageName: AGENT_INSTALLERS.codex[platform].packageName,
      },
      { kind: "npm", packageName: "@openai/codex" },
    );
  }
});

test("npm installer environment preserves the parent environment", () => {
  const environment = installerEnvironment(
    AGENT_INSTALLERS.codex.linux,
    { PATH: "/test/bin", NPM_CONFIG_YES: "false" },
  );

  assert.equal(environment.PATH, "/test/bin");
  assert.equal(environment.NPM_CONFIG_YES, "true");
  assert.equal(environment.NPM_CONFIG_UPDATE_NOTIFIER, "false");
});

test("npm installer commands are displayed accurately", () => {
  assert.equal(
    AGENT_INSTALLERS.claude.linux.display,
    "npm install --global @anthropic-ai/claude-code",
  );
  assert.equal(
    AGENT_INSTALLERS.codex.linux.display,
    "npm install --global @openai/codex",
  );
});

test("agy uses a process-level PowerShell policy on Windows", () => {
  const { args } = AGENT_INSTALLERS.agy.win32;
  const policyFlag = args.indexOf("-ExecutionPolicy");
  assert.ok(policyFlag >= 0 && policyFlag < args.indexOf("-Command"));
  assert.equal(args[policyFlag + 1], "Bypass");
});

test("the Windows installer avoids script shims and keeps execution policy changes opt-in", () => {
  const installer = readFileSync(new URL("../scripts/install.ps1", import.meta.url), "utf8");
  assert.doesNotMatch(installer, /&\s+npm(?:\s|$)/i);
  assert.doesNotMatch(installer, /&\s+(?:node|npx|claude|codex)(?:\s|$)/i);
  assert.match(installer, /catch\s*\[System\.Management\.Automation\.PSSecurityException\]/);

  const resolver = installer.match(/^function Resolve-Executable\b[\s\S]*?^}/m)?.[0];
  assert.match(resolver, /Get-Command[^\r\n]*-CommandType Application[^\r\n]*[\s\S]*\$fallback = Get-Command/);
  assert.match(resolver, /\$source\) -ieq "\.ps1"\) \{[\s\S]*?return \$null\s*\}/);

  const executableBody = installer
    .replace(/^    \$policyErrorMessage = @'\r?\n[\s\S]*?^'@\r?$/m, "")
    .replace(/^\s*Write-Host '    Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned'\r?$/m, "");
  assert.doesNotMatch(executableBody, /\bSet-ExecutionPolicy\b/i);
});

test("the Windows installer stops supervisor and daemon processes before overwriting an existing version slot", () => {
  const installer = readFileSync(new URL("../scripts/install.ps1", import.meta.url), "utf8");
  const stopFn = installer.match(/^function Stop-PreviousOriginRouterService\b[\s\S]*?^}/m)?.[0];
  assert.ok(stopFn, "Stop-PreviousOriginRouterService should exist");
  // Must match both `daemon` and v0.8.0 `daemon-supervisor`, and terminate supervisors first.
  assert.match(stopFn, /daemon\(\?:-supervisor\)\?/);
  assert.match(stopFn, /daemon-supervisor/);
  // Must match both quoted and unquoted --originrouter-service-home arguments.
  assert.match(stopFn, /--originrouter-service-home\\s\+\(\?:"/);
  // Must call Stop-PreviousOriginRouterService before commitManagedSlot.js when the target slot already exists.
  const stopCallIdx = installer.indexOf("Stop-PreviousOriginRouterService -PackageRoot");
  const commitIdx = installer.indexOf("$activatedVersion = (& $nodeCommand $commitScript");
  const dryRunExitIdx = installer.indexOf("Write-PowerShellPolicyNoticeIfRestricted\n        exit 0");
  assert.ok(stopCallIdx > 0, "installer should invoke Stop-PreviousOriginRouterService for same-version refreshes");
  assert.ok(stopCallIdx < commitIdx, "service stop must happen before commitManagedSlot.js renames the existing slot");
  if (dryRunExitIdx > 0) {
    assert.ok(dryRunExitIdx < stopCallIdx, "dry-run must exit before stopping any running service");
  }
});

test("agent path refresh keeps the parent path and adds user-level bins", async () => {
  const environment = { HOME: "/tmp/originrouter-test-home", PATH: "/test/bin" };
  const refreshed = await refreshAgentPath({ env: environment, platformName: "linux" });

  assert.equal(refreshed.at(-1), "/test/bin");
  assert.equal(environment.PATH, refreshed.join(":"));
  assert.ok(refreshed.includes(join(environment.HOME, ".local", "bin")));
  assert.ok(refreshed.includes(join(environment.HOME, ".npm-global", "bin")));
});

test('noninteractive setup installs agy only after explicit opt-in', () => {
  const home = mkdtempSync(join(tmpdir(), 'setup-agy-test-'));
  try {
    const env = { HOME: home, USERPROFILE: home, PATH: home, ORIGINROUTER_HOME: join(home, 'state'), ORIGINROUTER_DISABLE_UPDATE_CHECK: '1' };
    const bin = fileURLToPath(new URL('../bin/originrouter.js', import.meta.url));
    const run = extra => execFileSync(process.execPath, [bin, 'setup', '--dry-run', '--yes', '--no-proxy', ...extra], { env, encoding: 'utf8', timeout: 15000 });
    assert.doesNotMatch(run([]), /https:\/\/antigravity\.google\/cli\/install\./);
    assert.match(run(['--with-agy']), /https:\/\/antigravity\.google\/cli\/install\./);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
