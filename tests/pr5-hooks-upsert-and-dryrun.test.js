import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionService } from "../src/extensions/extensionService.js";

test("PR 5 + P0-2 + P1-1: stdin-JSON recipes dry-run without fake env vars, atomic edit preserves .bak, and Codex never mutates config.toml", async () => {
  const dir = mkdtempSync(join(tmpdir(), "or-pr5-hooks-"));
  const home = join(dir, "home");
  const stateDir = join(dir, "state");
  mkdirSync(join(home, ".codex"), { recursive: true });
  const tomlOriginal = "# User codex config\nmodel = \"o3\"\n";
  writeFileSync(join(home, ".codex", "config.toml"), tomlOriginal);

  try {
    const svc = new ExtensionService({ stateDir, home, deviceId: "dev-1" });

    // 1. Exact stdin-JSON protect_sensitive_files recipe (no CLAUDE_FILE_PATH / TOOL_INPUT env vars)
    const protectCmd = `node -e "const fs=require('fs');const d=JSON.parse(fs.readFileSync(0,'utf8')||'{}');const p=String(d.tool_input?.file_path||d.tool_input?.path||'');if(/(?:^|[\\\\/])(?:\\.env(?:\\..+)?|.*\\.pem|.*secrets.*)$/i.test(p)){console.error('Blocked sensitive file: '+p);process.exit(2)}"`;
    const inv1 = await svc.handle("hooks.upsert", {
      harness: "claude",
      scope: "user",
      event: "PreToolUse",
      matcher: "Edit|Write",
      handlerType: "command",
      command: protectCmd,
      timeoutSec: 15,
      recipeId: "protect_sensitive_files",
    });
    assert.equal(inv1.capabilities.hooksUpsert, true);
    assert.equal(inv1.capabilities.hooksTest, true);
    const created = inv1.hooks.find((h) => h.harness === "claude" && h.event === "PreToolUse");
    assert.ok(created);

    // 2. Dry-run writing .env -> exitCode 2 / block
    const blocked = await svc.handle("hooks.test", {
      id: created.id,
      samplePayload: { tool_name: "Write", tool_input: { file_path: "/repo/.env" } },
    });
    assert.equal(blocked.exitCode, 2);
    assert.equal(blocked.decision, "block");
    assert.match(blocked.stderr, /Blocked sensitive file/);

    // 3. Dry-run writing main.dart -> exitCode 0 / allow
    const allowed = await svc.handle("hooks.test", {
      id: created.id,
      samplePayload: { tool_name: "Write", tool_input: { file_path: "/repo/main.dart" } },
    });
    assert.equal(allowed.exitCode, 0);
    assert.equal(allowed.decision, "allow");

    // 4. Verify Dry-Run does NOT inject fake CLAUDE_FILE_PATH or TOOL_INPUT env vars
    const envProbe = await svc.handle("hooks.test", {
      handlerType: "command",
      command: `node -e "process.stdout.write(JSON.stringify({f:process.env.CLAUDE_FILE_PATH||null,t:process.env.TOOL_INPUT||null}))"`,
      samplePayload: { tool_name: "Write", tool_input: { file_path: "/repo/.env" } },
    });
    assert.equal(envProbe.exitCode, 0);
    assert.deepEqual(JSON.parse(envProbe.stdout), { f: null, t: null });

    // 5. Verify block_dangerous_shell stdin-JSON recipe
    const shellGuardCmd = `node -e "const fs=require('fs');const d=JSON.parse(fs.readFileSync(0,'utf8')||'{}');const c=String(d.tool_input?.command||'');if(/(?:rm\\s+-rf\\s+\\/|git\\s+push\\s+--force)/i.test(c)){console.error('Blocked dangerous command: '+c);process.exit(2)}"`;
    const blockedShell = await svc.handle("hooks.test", {
      handlerType: "command",
      command: shellGuardCmd,
      samplePayload: { tool_name: "Bash", tool_input: { command: "git push --force origin main" } },
    });
    assert.equal(blockedShell.exitCode, 2);
    assert.equal(blockedShell.decision, "block");
    const allowedShell = await svc.handle("hooks.test", {
      handlerType: "command",
      command: shellGuardCmd,
      samplePayload: { tool_name: "Bash", tool_input: { command: "git status" } },
    });
    assert.equal(allowedShell.exitCode, 0);
    assert.equal(allowedShell.decision, "allow");

    // 6. P1-1: Same-file atomic edit preserves pre-edit hook in .bak and keeps old hook on invalid edit
    await assert.rejects(
      () => svc.handle("hooks.upsert", {
        id: created.id,
        harness: "claude",
        scope: "user",
        event: "PreToolUse",
        handlerType: "command",
        command: "",
      }),
      (err) => err.code === "invalid_hook_definition",
    );
    const stillPresent = (await svc.handle("inventory")).hooks.find((h) => h.id === created.id);
    assert.ok(stillPresent, "old hook must survive failed edit");

    const editedInv = await svc.handle("hooks.upsert", {
      id: created.id,
      harness: "claude",
      scope: "user",
      event: "PreToolUse",
      matcher: "Write",
      handlerType: "command",
      command: "echo edited-hook",
    });
    const claudeSettings = join(home, ".claude", "settings.json");
    const bakContent = readFileSync(`${claudeSettings}.bak`, "utf8");
    assert.match(bakContent, /Blocked sensitive file/, ".bak must preserve the pre-edit hook");
    assert.ok(editedInv.hooks.some((h) => h.command === "echo edited-hook"));
    assert.ok(!editedInv.hooks.some((h) => h.id === created.id));

    // 7. Codex hook writes ONLY hooks.json and NEVER modifies config.toml
    const inv2 = await svc.handle("hooks.upsert", {
      harness: "codex",
      scope: "user",
      event: "PostToolUse",
      matcher: "Edit|Write",
      handlerType: "command",
      command: "echo formatted",
    });
    assert.ok(inv2.hooks.some((h) => h.harness === "codex" && h.event === "PostToolUse"));
    assert.equal(readFileSync(join(home, ".codex", "config.toml"), "utf8"), tomlOriginal);
    const codexHooksJson = JSON.parse(readFileSync(join(home, ".codex", "hooks.json"), "utf8"));
    assert.ok(Array.isArray(codexHooksJson.hooks.PostToolUse));

    // 8. Unsupported handlerType for Codex is rejected with hook_unsupported_for_harness
    await assert.rejects(
      () => svc.handle("hooks.upsert", {
        harness: "codex",
        scope: "user",
        event: "PreToolUse",
        handlerType: "prompt",
        prompt: "check it",
      }),
      (err) => err.code === "hook_unsupported_for_harness",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-1: remote hooks.test enforces remoteWritePolicy (Tier 2 for draft, Tier 1 for saved id)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "or-pr5-hook-policy-"));
  const home = join(dir, "home");
  const stateDir = join(dir, "state");
  mkdirSync(home, { recursive: true });
  try {
    let trusted = false;
    const svc = new ExtensionService({
      stateDir,
      home,
      deviceId: "dev-1",
      verifyTrustedPeer: () => trusted,
    });
    const inv = await svc.handle("hooks.upsert", {
      harness: "claude",
      scope: "user",
      event: "Stop",
      handlerType: "command",
      command: "echo ok",
    });
    const savedId = inv.hooks.find((h) => h.harness === "claude").id;

    // Under verified_only: untrusted remote draft test (Tier 2) is rejected; saved id (Tier 1) is allowed
    await svc.handle("policy.set", { remoteWritePolicy: "verified_only" }, { remote: false });
    await assert.rejects(
      () => svc.handle("hooks.test", { handlerType: "command", command: "echo rce" }, { remote: true, sourceDeviceId: "app-1" }),
      (err) => err.code === "verified_device_required",
    );
    const savedRun = await svc.handle("hooks.test", { id: savedId }, { remote: true, sourceDeviceId: "app-1" });
    assert.equal(savedRun.exitCode, 0);

    // Trusted peer passes draft test
    trusted = true;
    const trustedDraft = await svc.handle("hooks.test", { handlerType: "command", command: "echo trusted" }, { remote: true, sourceDeviceId: "app-1" });
    assert.equal(trustedDraft.exitCode, 0);

    // Under direct_only: BOTH draft and saved id remote tests are rejected
    await svc.handle("policy.set", { remoteWritePolicy: "direct_only" }, { remote: false });
    await assert.rejects(
      () => svc.handle("hooks.test", { handlerType: "command", command: "echo blocked" }, { remote: true, sourceDeviceId: "app-1" }),
      (err) => err.code === "direct_required",
    );
    await assert.rejects(
      () => svc.handle("hooks.test", { id: savedId }, { remote: true, sourceDeviceId: "app-1" }),
      (err) => err.code === "direct_required",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
