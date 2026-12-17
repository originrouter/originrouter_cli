import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, symlink, lstat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { ExtensionService } from "../src/extensions/extensionService.js";

async function fixture(run) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "extension-skills-rules-")));
  try {
    const home = join(root, "home");
    const stateDir = join(root, "state");
    const workspace = join(root, "workspace");
    await Promise.all([home, stateDir, workspace].map((path) => mkdir(path)));
    const catalog = { getRegisteredWorkspaceWithoutFilesystem: (path) =>
      path === workspace ? { canonical_path: workspace } : null };
    const service = new ExtensionService({ home, stateDir, catalog });
    await run({ root, home, stateDir, workspace, service });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("Rules reject traversals and symlinks, use optimistic saves, and create references atomically", async () => {
  await fixture(async ({ root, workspace, service }) => {
    const allowed = join(workspace, "AGENTS.md");
    const outside = join(root, "private.md");
    const symlinked = join(workspace, "AGENTS.override.md");
    await writeFile(allowed, "# Safe");
    await writeFile(outside, "outside");
    await symlink(outside, symlinked);
    const request = (action, input = {}, context) => service.handle(action, { workspacePath: workspace, ...input }, context);
    const { rules, ruleLinkSource } = await request("inventory");
    assert.equal(rules.length, 1);
    assert.equal(ruleLinkSource, "AGENTS.md");
    for (const path of [outside, symlinked, "../../etc/passwd", "~/.ssh/id_rsa"]) {
      await assert.rejects(request("rules.get", { path }), { statusCode: 403 });
      await assert.rejects(request("rules.set", { path }), { statusCode: 403 });
    }
    const view = await request("rules.get", { path: allowed }, { remote: true });
    await assert.rejects(request("rules.set", { path: allowed, mtimeMs: 1, content: "# Updated" }), { statusCode: 409 });
    await assert.rejects(request("rules.set", { path: allowed, mtimeMs: view.mtimeMs, content: "# Updated" }, { remote: true }), { statusCode: 403 });
    await request("rules.set", { path: allowed, mtimeMs: view.mtimeMs, content: "# Updated" });
    await request("rules.link");
    assert.equal(await readFile(allowed, "utf8"), "# Updated");
    assert.equal(await readFile(`${allowed}.bak`, "utf8"), "# Safe");
    assert.equal(await readFile(join(workspace, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
  });
});

test("Skills share one master directory, restore links, and reject arbitrary paths", async () => {
  await fixture(async ({ root, home, service }) => {
    const source = join(root, "source");
    await mkdir(source);
    await writeFile(join(source, "SKILL.md"), "---\ndescription: Example\n---\n");
    const installed = await service.handle("skills.install", { source, name: "example", targets: ["claude", "codex"] });
    const [skill] = installed.skills;
    assert.deepEqual(skill.targets, ["shared", "claude", "codex"]);
    const shared = join(home, ".agents", "skills", "example");
    const claude = join(home, ".claude", "skills", "example");
    assert.equal(await realpath(claude), shared);
    const disabled = await service.handle("skills.target", { id: skill.id, enabled: false }, { remote: true });
    assert.equal(disabled.skills[0].enabled, false);
    await assert.rejects(lstat(claude), { code: "ENOENT" });
    await service.handle("skills.target", { id: skill.id, enabled: true });
    assert.equal(await realpath(claude), shared);
    await assert.rejects(service.handle("skills.delete", { id: source }), { statusCode: 403 });
    await service.handle("skills.delete", { id: skill.id });
    await assert.rejects(lstat(shared), { code: "ENOENT" });
    assert.equal(await readFile(join(source, "SKILL.md"), "utf8"), "---\ndescription: Example\n---\n");
  });
});
