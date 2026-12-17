import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { ExtensionService } from "../src/extensions/extensionService.js";
import { agyHookBlock } from "../src/adapters/agy/hookSettings.js";

test("Hook soft disable preserves neighboring handlers and full native configuration", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "extension-hooks-")));
  try {
    const home = join(root, "home");
    const claude = join(home, ".claude", "settings.json");
    const agy = join(home, ".gemini", "config", "hooks.json");
    await Promise.all([mkdir(join(home, ".claude"), { recursive: true }), mkdir(join(home, ".gemini", "config"), { recursive: true })]);
    const userHook = { type: "command", command: "OPENAI_API_KEY=example-secret formatter", env: { TOKEN: "keep-me" }, timeout: 3 };
    const unrelated = { type: "command", command: "audit" };
    const original = { permissions: { allow: [] }, hooks: { PreToolUse: [{ matcher: "Edit", hooks: [userHook, unrelated] }] } };
    const managed = { "originrouter-cli-v1": agyHookBlock() };
    await writeFile(claude, JSON.stringify(original));
    await writeFile(agy, JSON.stringify(managed));
    const service = new ExtensionService({ home, stateDir: join(root, "state") });
    const inventory = await service.handle("inventory");
    const row = inventory.hooks.find((row) => row.harness === "claude" && row.summary.includes("formatter"));
    const locked = inventory.hooks.find((row) => row.harness === "agy" && row.managed);
    assert.ok(locked);
    assert.ok(!JSON.stringify(inventory).includes("example-secret"));
    assert.ok(!JSON.stringify(inventory).includes("keep-me"));
    for (const action of ["hooks.target", "hooks.delete"]) {
      await assert.rejects(service.handle(action, { id: locked.id, enabled: false }), { statusCode: 403 });
    }
    const disable = await service.handle("hooks.target", { id: row.id, enabled: false }, { remote: true });
    assert.equal(disable.hooks.find((value) => value.id === row.id).enabled, false);
    const updated = JSON.parse(await readFile(claude, "utf8"));
    assert.deepEqual(updated.hooks.PreToolUse[0].hooks, [unrelated]);
    await service.handle("hooks.target", { id: row.id, enabled: true });
    assert.deepEqual(JSON.parse(await readFile(claude, "utf8")), original);
    assert.deepEqual(JSON.parse(await readFile(agy, "utf8")), managed);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
