import assert from "node:assert/strict";
import test from "node:test";
import { AgentCliVersionService } from "../src/runtime/agentCliVersionService.js";

function fixture(overrides = {}) {
  let version = "2.1.10";
  const calls = [];
  const service = new AgentCliVersionService({
    find(agent) {
      if (agent === "agy") return null;
      const command = `/home/user/bin/${agent}`;
      const realPath = agent === "codex" ? "/opt/homebrew/Caskroom/codex/1.2.3/codex" : command;
      return { command, realPath, env: {} };
    },
    writable: () => true,
    async latest() { return "2.1.11"; },
    async run(command, args) {
      calls.push([command, args]);
      if (args[0] === "update") version = "2.1.11";
      return { stdout: version };
    },
    ...overrides,
  });
  return { service, calls };
}

test("detects Homebrew ownership, skips unavailable binaries and caches release lookups", async () => {
  let requests = 0;
  const { service, calls } = fixture({ latest: async () => (++requests, "2.1.11") });
  const { runtimes: [claude, codex, agy] } = await service.inspectAgentClis();
  assert.equal(claude.runnable, true);
  assert.equal(claude.update_available, true);
  assert.equal(codex.install_source, "homebrew_cask");
  assert.equal(codex.runnable, false);
  assert.equal(codex.update_command, "brew upgrade --cask codex");
  assert.equal(agy.installed, false);
  await service.inspectAgentClis();
  assert.equal(requests, 2);
  await service.inspectAgentClis({ forceRefresh: true });
  assert.equal(requests, 4);
  assert.equal((await service.updateAgentCli("codex", { force: true })).reason, "manual_update_required");
  assert.equal(calls.some(([, args]) => args[0] === "update"), false);
});

test("active sessions require explicit confirmation and concurrent clicks share a lock", async () => {
  const { service, calls } = fixture({ activeSessions: () => 2 });
  assert.deepEqual(await service.updateAgentCli("claude"), {
    updated: false, needs_force_confirmation: true, active_sessions: 2,
  });
  const updating = service.updateAgentCli("claude", { force: true });
  assert.equal((await service.updateAgentCli("claude", { force: true })).reason, "update_in_progress");
  assert.deepEqual(await updating, { updated: true, before_version: "2.1.10", after_version: "2.1.11", output: "2.1.11" });
  assert.equal(calls.filter(([, args]) => args[0] === "update").length, 1);
});

test("npm installs offer the npm command even when globally writable", async () => {
  const packages = { claude: "@anthropic-ai/claude-code", codex: "@openai/codex" };
  const { service, calls } = fixture({
    find(agent) {
      const name = packages[agent];
      return name ? { command: `/prefix/bin/${agent}`, realPath: `/prefix/lib/node_modules/${name}/dist/cli.js`, env: {} } : null;
    },
  });
  const { runtimes } = await service.inspectAgentClis();
  for (const runtime of runtimes.filter(({ installed }) => installed)) {
    assert.equal(runtime.install_source, "npm");
    assert.equal(runtime.runnable, false);
    assert.equal(runtime.update_command, `npm install --global ${packages[runtime.agent]}@latest`);
    assert.equal((await service.updateAgentCli(runtime.agent, { force: true })).reason, "manual_update_required");
  }
  assert.ok(calls.every(([, args]) => args[0] === "--version"));
});

test("a successful command exit without a newer version is reported as unchanged", async () => {
  const { service } = fixture({ run: async () => ({ stdout: "2.1.10" }) });
  assert.equal((await service.updateAgentCli("claude")).reason, "version_unchanged");
});
