import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  agentDefaultsSnapshotFromConfig,
  resolveDefaultAgentAutonomy,
  setAgentDefaults,
} from "../src/runtime/agentDefaults.js";
import { deleteApprovalPolicy } from "../src/runtime/approvalPolicyStore.js";
import { startLocalApi } from "../src/local/localApi.js";
import { ensureApiToken } from "../src/persistence/authToken.js";
import { readConfig, writeConfig } from "../src/persistence/state.js";

function signedAiReviewTemplate(overrides = {}) {
  const template = {
    protocol_version: "1",
    template_id: "ait_routine_dev_01",
    name: "Routine Dev",
    instructions: "Allow routine workspace work and ask on risky operations.",
    allowed_scopes: ["read_tools", "workspace_edits"],
    applicability: {},
    ...overrides,
  };
  const canonical = JSON.stringify(
    Object.fromEntries(Object.keys(template).sort().map((k) => [k, template[k]])),
  );
  const content_hash = createHash("sha256").update(canonical).digest("hex");
  return { ...template, version: 1, content_hash };
}

function customPolicyDoc(id = "team_safe") {
  return {
    version: 2,
    id,
    name: "Team Safe",
    defaults: { unmatched: "ask", parse_error: "ask", unknown: "ask" },
    rules: [
      {
        id: "allow-read",
        effect: "allow",
        actions: ["file.read"],
        reason: "Allow workspace reads",
      },
    ],
  };
}

test("agentDefaults snapshot defaults cleanly to claude + manual", () => {
  const snap = agentDefaultsSnapshotFromConfig({});
  assert.equal(snap.configured, true);
  assert.equal(snap.runtime, "claude");
  assert.equal(snap.permission_profile, "manual");
  assert.equal(snap.ai_review_template_id, "");
  assert.equal(snap.approval_policy_id, "");
});

test("setAgentDefaults persists signed ai_review snapshot and resolves offline", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "or-defaults-"));
  try {
    const template = signedAiReviewTemplate();
    const next = setAgentDefaults({}, {
      runtime: "codex",
      permission_profile: "ai_review",
      ai_review_policy: template,
    }, { stateDir: tmpDir, deviceId: "dev_mac" });

    const snap = agentDefaultsSnapshotFromConfig(next);
    assert.equal(snap.runtime, "codex");
    assert.equal(snap.permission_profile, "ai_review");
    assert.equal(snap.ai_review_template_id, "ait_routine_dev_01");
    assert.equal(snap.ai_review_template_name, "Routine Dev");
    assert.equal(snap.ai_review_content_hash, template.content_hash);

    const resolved = resolveDefaultAgentAutonomy(next, {
      stateDir: tmpDir,
      deviceId: "dev_mac",
      cwd: tmpDir,
    });
    assert.equal(resolved.profile, "ai_review");
    assert.equal(resolved.aiReviewPolicy.template_id, "ait_routine_dev_01");
    assert.equal(resolved.warning, "");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("setAgentDefaults deploys custom policy bundle and falls back safely if policy file is deleted", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "or-defaults-policy-"));
  try {
    const doc = customPolicyDoc("team_safe");
    const next = setAgentDefaults({}, {
      runtime: "claude",
      permission_profile: "custom",
      policy_id: "team_safe",
      policy_bundle: { id: "team_safe", content: doc },
    }, { stateDir: tmpDir, deviceId: "dev_mac" });

    const snap = agentDefaultsSnapshotFromConfig(next);
    assert.equal(snap.permission_profile, "custom");
    assert.equal(snap.approval_policy_id, "team_safe");
    assert.equal(snap.approval_policy_name, "Team Safe");
    assert.ok(snap.approval_policy_revision.length === 64);

    const resolved = resolveDefaultAgentAutonomy(next, { stateDir: tmpDir });
    assert.equal(resolved.profile, "custom");
    assert.equal(resolved.approvalPolicy.policy.id, "team_safe");
    assert.equal(resolved.warning, "");

    deleteApprovalPolicy("team_safe", { stateDir: tmpDir });
    const degraded = resolveDefaultAgentAutonomy(next, { stateDir: tmpDir });
    assert.equal(degraded.profile, "manual");
    assert.match(degraded.warning, /falling back to manual/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("setAgentDefaults accepts built-in protected policy without read-only overwrite failure", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "or-defaults-protected-"));
  try {
    const next = setAgentDefaults({}, {
      runtime: "agy",
      permission_profile: "custom",
      policy_id: "protected",
      policy_bundle: { id: "protected", content: { id: "protected" } },
    }, { stateDir: tmpDir });

    const snap = agentDefaultsSnapshotFromConfig(next);
    assert.equal(snap.runtime, "agy");
    assert.equal(snap.permission_profile, "custom");
    assert.equal(snap.approval_policy_id, "protected");

    const resolved = resolveDefaultAgentAutonomy(next, { stateDir: tmpDir });
    assert.equal(resolved.profile, "custom");
    assert.equal(resolved.approvalPolicy.policy.id, "protected");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resolveDefaultAgentAutonomy respects ai_review workspace applicability without crashing", () => {
  const template = signedAiReviewTemplate({
    applicability: { workspace_reference: "/only/this/workspace" },
  });
  const next = setAgentDefaults({}, {
    runtime: "claude",
    permission_profile: "ai_review",
    ai_review_policy: template,
  });

  const mismatch = resolveDefaultAgentAutonomy(next, { cwd: "/some/other/dir" });
  assert.equal(mismatch.profile, "manual");
  assert.match(mismatch.warning, /falling back to manual/);

  const match = resolveDefaultAgentAutonomy(next, { cwd: "/only/this/workspace" });
  assert.equal(match.profile, "ai_review");
  assert.equal(match.warning, "");
});

test("setAgentDefaults with preserveExistingPermission changes runtime without losing ai_review snapshot", () => {
  const template = signedAiReviewTemplate();
  const withAi = setAgentDefaults({}, {
    runtime: "claude",
    permission_profile: "ai_review",
    ai_review_policy: template,
  });

  const runtimeOnly = setAgentDefaults(withAi, {
    runtime: "codex",
    permission_profile: "ai_review",
    preserve_existing_permission: true,
  });

  const snap = agentDefaultsSnapshotFromConfig(runtimeOnly);
  assert.equal(snap.runtime, "codex");
  assert.equal(snap.permission_profile, "ai_review");
  assert.equal(snap.ai_review_template_id, "ait_routine_dev_01");
  assert.equal(snap.ai_review_content_hash, template.content_hash);
});

test("setAgentDefaults installs file-based policyReference into device store so it survives original file deletion", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "or-defaults-file-"));
  const externalFile = path.join(tmpDir, "external-policy.json");
  try {
    writeFileSync(externalFile, JSON.stringify(customPolicyDoc("imported_policy"), null, 2));
    const next = setAgentDefaults({}, {
      runtime: "claude",
      permissionProfile: "custom",
      policyReference: externalFile,
    }, { stateDir: tmpDir });

    rmSync(externalFile, { force: true });
    const resolved = resolveDefaultAgentAutonomy(next, { stateDir: tmpDir });
    assert.equal(resolved.profile, "custom");
    assert.equal(resolved.approvalPolicy.policy.id, "imported_policy");
    assert.equal(resolved.warning, "");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("real localApi HTTP roundtrip serves /local/status and persists PUT /agent/defaults", async () => {
  const prevHome = process.env.ORIGINROUTER_HOME;
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), "or-localapi-defaults-"));
  process.env.ORIGINROUTER_HOME = tmpHome;
  const token = ensureApiToken(tmpHome);
  writeConfig({});
  let changedCalls = 0;
  const handle = await startLocalApi({
    port: 0,
    stateDir: tmpHome,
    deviceId: "dev_mac_real",
    deviceName: "MacBook",
    startedAt: new Date().toISOString(),
    version: "1.2.0",
    relayUrl: "wss://relay.example",
    relayConnected: () => true,
    getProxyStatus: async () => ({ state: "stopped" }),
    sessionManager: {
      compatibilityStatus: () => ({}),
      onLocalControlChanged: async () => { changedCalls += 1; },
    },
  });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const auth = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };

    const status1 = await fetch(`${base}/local/status`, { headers: auth }).then((r) => r.json());
    assert.equal(status1.ok, true);
    assert.equal(status1.agentDefaults.configured, true);
    assert.equal(status1.agentDefaults.runtime, "claude");
    assert.equal(status1.agentDefaults.permission_profile, "manual");

    const template = signedAiReviewTemplate();
    const put1 = await fetch(`${base}/agent/defaults`, {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({
        runtime: "codex",
        permission_profile: "ai_review",
        ai_review_policy: template,
      }),
    }).then((r) => r.json());
    assert.equal(put1.ok, true);
    assert.equal(put1.defaults.runtime, "codex");
    assert.equal(put1.defaults.permission_profile, "ai_review");
    assert.equal(put1.defaults.ai_review_template_id, "ait_routine_dev_01");
    assert.equal(changedCalls, 1);

    // Update only runtime via preserve_existing_permission and verify snapshot persists.
    const put2 = await fetch(`${base}/agent/defaults`, {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({
        runtime: "agy",
        permission_profile: "ai_review",
        preserve_existing_permission: true,
      }),
    }).then((r) => r.json());
    assert.equal(put2.ok, true);
    assert.equal(put2.defaults.runtime, "agy");
    assert.equal(put2.defaults.ai_review_template_id, "ait_routine_dev_01");

    const status2 = await fetch(`${base}/local/status`, { headers: auth }).then((r) => r.json());
    assert.equal(status2.agentDefaults.runtime, "agy");
    assert.equal(status2.agentDefaults.permission_profile, "ai_review");
    assert.equal(status2.agentDefaults.ai_review_content_hash, template.content_hash);

    const resolved = resolveDefaultAgentAutonomy(readConfig(), {
      stateDir: tmpHome,
      deviceId: "dev_mac_real",
      cwd: tmpHome,
    });
    assert.equal(resolved.profile, "ai_review");
    assert.equal(resolved.aiReviewPolicy.template_id, "ait_routine_dev_01");
  } finally {
    await handle.close();
    if (prevHome === undefined) delete process.env.ORIGINROUTER_HOME;
    else process.env.ORIGINROUTER_HOME = prevHome;
    rmSync(tmpHome, { recursive: true, force: true });
  }
});
