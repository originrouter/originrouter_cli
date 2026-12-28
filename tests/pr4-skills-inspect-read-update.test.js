import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionService } from "../src/extensions/extensionService.js";
import { normalizeSkillSource } from "../src/extensions/skills.js";

test("PR 4: normalizeSkillSource handles owner/repo, subpath, GitHub tree URL, and local path", () => {
  const s1 = normalizeSkillSource("anthropics/skills");
  assert.equal(s1.kind, "git");
  assert.equal(s1.repoUrl, "https://github.com/anthropics/skills.git");
  assert.equal(s1.subpath, "");

  const s2 = normalizeSkillSource("anthropics/skills/skills/frontend-design");
  assert.equal(s2.repoUrl, "https://github.com/anthropics/skills.git");
  assert.equal(s2.subpath, "skills/frontend-design");

  const s3 = normalizeSkillSource("https://github.com/anthropics/skills/tree/main/skills/pdf");
  assert.equal(s3.ref, "main");
  assert.equal(s3.subpath, "skills/pdf");
});

test("PR 4: skills inspect detects executable scripts, installs via inspectToken, and reads SKILL.md", async () => {
  const dir = mkdtempSync(join(tmpdir(), "or-pr4-skills-"));
  const home = join(dir, "home");
  const stateDir = join(dir, "state");
  const srcSkill = join(dir, "frontend-design");
  mkdirSync(join(srcSkill, "scripts"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(srcSkill, "SKILL.md"),
    "---\nname: frontend-design\ndescription: Distinct UI\n---\n# Frontend Design\nHello!",
  );
  writeFileSync(join(srcSkill, "scripts", "check.sh"), "#!/bin/sh\necho hi\n");

  try {
    const svc = new ExtensionService({ stateDir, home, deviceId: "dev-1" });
    const inspected = await svc.handle("skills.inspect", { source: srcSkill }, { remote: false });
    assert.equal(inspected.resolvedName, "frontend-design");
    assert.equal(inspected.riskLevel, "medium");
    assert.deepEqual(inspected.executableFiles, ["scripts/check.sh"]);
    assert.ok(inspected.inspectToken.startsWith("ins_"));
    assert.match(inspected.skillMdPreview, /# Frontend Design/);

    const installed = await svc.handle("skills.install", {
      inspectToken: inspected.inspectToken,
      targets: ["claude", "codex"],
    }, { remote: false });
    assert.equal(installed.capabilities.skillsInspect, true);
    assert.equal(installed.capabilities.skillsRead, true);
    assert.equal(installed.capabilities.skillsUpdate, true);
    const skill = installed.skills.find((s) => s.name === "frontend-design");
    assert.ok(skill);
    assert.equal(skill.hasScripts, true);
    assert.deepEqual(skill.scriptFiles, ["scripts/check.sh"]);

    const readRes = await svc.handle("skills.read", { id: skill.id }, { remote: true });
    assert.match(readRes.content, /# Frontend Design/);
    assert.deepEqual(readRes.executableFiles, ["scripts/check.sh"]);
    assert.equal(readRes.source.kind, "local");

    // P2: inspectCache caps at 8 entries and evicts oldest staging directories
    const tokens = [];
    for (let i = 0; i < 10; i++) {
      const res = await svc.handle("skills.inspect", { source: srcSkill, name: `skill-${i}` }, { remote: false });
      tokens.push(res.inspectToken);
    }
    assert.equal(svc.skills.inspectCache.size, 8);
    assert.equal(svc.skills.inspectCache.has(tokens[0]), false);
    assert.equal(svc.skills.inspectCache.has(tokens[1]), false);
    assert.equal(svc.skills.inspectCache.has(tokens[9]), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
