import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, symlink, lstat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { readContextFile } from "../src/context/staticScanner.js";
import { buildSessionContextManifest } from "../src/context/sessionContextManifest.js";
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
    await service.handle("policy.set", { remoteWritePolicy: "direct_only" }, { remote: false });
    await assert.rejects(request("rules.set", { path: allowed, mtimeMs: view.mtimeMs, content: "# Updated" }, { remote: true }), { statusCode: 403 });
    await service.handle("policy.set", { remoteWritePolicy: "e2ee_trusted" }, { remote: false });
    await request("rules.set", { path: allowed, mtimeMs: view.mtimeMs, content: "# Updated" });
    await request("rules.link");
    assert.equal(await readFile(allowed, "utf8"), "# Updated");
    assert.equal(await readFile(`${allowed}.bak`, "utf8"), "# Safe");
    assert.equal(await readFile(join(workspace, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
  });
});

test("Managed Skills distribute independently, restore links, and preview from the custom state directory", async () => {
  await fixture(async ({ root, home, stateDir, service }) => {
    const source = join(root, "source");
    await mkdir(source);
    const markdown = "---\ndescription: Example\n---\n";
    await writeFile(join(source, "SKILL.md"), markdown);
    const request = (action, input) => service.handle(action, input);
    const { skills: [skill] } = await request("skills.install", { source, name: "example", targets: ["claude"] });
    assert.deepEqual(skill.targets, ["claude"]);
    assert.equal(skill.managedStore, true);
    assert.deepEqual(skill.nativeTargets, []);
    const managed = join(stateDir, "managed-skills", "example");
    const links = {
      claude: join(home, ".claude", "skills", "example"),
      codex: join(home, ".codex", "skills", "example"),
      agy: join(home, ".gemini", "antigravity-cli", "skills", "example"),
    };
    assert.equal(await realpath(links.claude), managed);
    await assert.rejects(lstat(join(home, ".agents", "skills", "example")), { code: "ENOENT" });
    for (const agent of ["codex", "agy"]) await assert.rejects(lstat(links[agent]), { code: "ENOENT" });
    const manifest = (agent) => buildSessionContextManifest({ require: () => ({ agent }) },
      "session-a", { home, stateDir });
    const [preview] = (await manifest("claude")).skills;
    assert.equal(preview.path, join(links.claude, "SKILL.md"));
    assert.equal((await readContextFile({ path: preview.path, home, stateDir })).content, markdown);
    assert.deepEqual((await manifest("codex")).skills, []);
    assert.deepEqual((await manifest("agy")).skills, []);
    for (const [harness, link] of Object.entries(links)) {
      await request("skills.target", { id: skill.id, harness, enabled: true });
      assert.equal(await realpath(link), managed);
      await request("skills.target", { id: skill.id, harness, enabled: false });
      await assert.rejects(lstat(link), { code: "ENOENT" });
    }
    await request("skills.target", { id: skill.id, harness: "claude", enabled: true });
    const { skills: [disabled] } = await request("skills.target", { id: skill.id, enabled: false });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.managedStore, true);
    await assert.rejects(lstat(links.claude), { code: "ENOENT" });
    await assert.rejects(request("skills.install", { source, name: "example" }), { code: "extensions_conflict" });
    await request("skills.target", { id: skill.id, enabled: true });
    assert.equal(await realpath(links.claude), managed);
    await assert.rejects(request("skills.delete", { id: source }), { statusCode: 403 });
    await request("skills.delete", { id: skill.id });
    await assert.rejects(lstat(managed), { code: "ENOENT" });
    assert.equal(await readFile(join(source, "SKILL.md"), "utf8"), markdown);
  });
});

test("Legacy shared Skills report native targets and remove only links that actually exist", async () => {
  await fixture(async ({ home, stateDir, service }) => {
    const shared = join(home, ".agents", "skills", "legacy");
    const claude = join(home, ".claude", "skills", "legacy");
    const codex = join(home, ".codex", "skills", "legacy");
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, "SKILL.md"), "# Legacy");
    await mkdir(join(codex, ".."), { recursive: true });
    await symlink(shared, codex, process.platform === "win32" ? "junction" : "dir");
    const { skills: [skill] } = await service.handle("inventory");
    assert.equal(skill.managedStore, false);
    assert.deepEqual(skill.nativeTargets, ["codex", "agy"]);
    assert.deepEqual(skill.targets, ["codex", "agy"]);
    for (const harness of skill.nativeTargets) {
      await assert.rejects(service.handle("skills.target", { id: skill.id, harness, enabled: false }),
        { statusCode: 400, code: "native_shared_target" });
    }
    await service.handle("skills.target", { id: skill.id, harness: "claude", enabled: true });
    assert.equal(await realpath(claude), shared);
    const { skills: [disabled] } = await service.handle("skills.target", { id: skill.id, enabled: false });
    assert.deepEqual(disabled.nativeTargets, ["codex", "agy"]);
    assert.equal(disabled.enabled, false);
    for (const path of [shared, claude, codex]) await assert.rejects(lstat(path), { code: "ENOENT" });
    assert.equal(await readFile(join(stateDir, "disabled-skills", skill.id, "SKILL.md"), "utf8"), "# Legacy");
    await service.handle("skills.target", { id: skill.id, enabled: true });
    assert.equal(await realpath(claude), shared);
    assert.equal(await realpath(codex), shared);
    await assert.rejects(service.handle("skills.install", { source: shared, name: "legacy", targets: ["codex"] }),
      { statusCode: 409, code: "extensions_conflict" });
    await service.handle("skills.target", { id: skill.id, harness: "claude", enabled: false });
    await assert.rejects(lstat(claude), { code: "ENOENT" });
  });
});

test("Context previews reject a redirected managed Skill root", async () => {
  await fixture(async ({ root, home, stateDir }) => {
    const external = join(root, "external");
    const skill = join(external, "example");
    const claudeSkills = join(home, ".claude", "skills");
    await mkdir(skill, { recursive: true });
    await mkdir(claudeSkills, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "# Outside managed store");
    const managed = join(stateDir, "managed-skills");
    const native = join(claudeSkills, "example");
    const type = process.platform === "win32" ? "junction" : "dir";
    await symlink(external, managed, type);
    await symlink(join(managed, "example"), native, type);
    await assert.rejects(readContextFile({ path: join(native, "SKILL.md"), home, stateDir }),
      { statusCode: 403, code: "context_path_forbidden" });
  });
});
