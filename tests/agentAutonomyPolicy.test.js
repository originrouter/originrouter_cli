import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAutonomyStatusEvent,
  effectiveAutonomyScopes,
  evaluateAutonomyInteraction,
  invalidAutonomyScopes,
  normalizeAutonomyScopes,
  normalizeAutonomyProfile,
  resolveWithAutonomy,
} from "../src/runtime/agentAutonomyPolicy.js";

const permission = (payload, extra = {}) => ({
  interactionId: "permission-1",
  kind: "permission",
  payload,
  containsSecret: false,
  ...extra,
});

test("requests outside the selected AI scopes stay manual without contacting the reviewer", async () => {
  let modelCalls = 0;
  const resolved = await resolveWithAutonomy({
    request: permission({ tool: "Bash", command: "git status", cwd: "/tmp/project" }),
    profile: "ai_review", workspaceRoot: "/tmp/project",
    aiReviewPolicy: { allowed_scopes: ["read_tools"] },
    aiReviewer: { review: async () => { modelCalls++; return { decision: "deny" }; } },
    requestInteraction: async () => ({ action: "allow", user: true }),
  });
  assert.equal(resolved.user, true);
  assert.equal(modelCalls, 0);
});

test("guarded autonomy allows routine workspace work", () => {
  const command = evaluateAutonomyInteraction(
    permission({ tool: "command", command: "git status", cwd: "/tmp/project" }),
    { profile: "guarded", workspaceRoot: "/tmp/project" },
  );
  assert.equal(command.autoResolve, true);
  assert.equal(command.action, "allow");

  const edit = evaluateAutonomyInteraction(
    permission({ tool: "Edit", tool_input: { file_path: "src/app.js" } }),
    { profile: "guarded", workspaceRoot: "/tmp/project" },
  );
  assert.equal(edit.autoResolve, true);

  for (const diagnostic of [
    "sw_vers",
    "uptime",
    "system_profiler SPSoftwareDataType",
    "command -v originrouter",
    "originrouter --version",
    "brew list --versions originrouter-cli",
    "launchctl list",
  ]) {
    const result = evaluateAutonomyInteraction(
      permission({ tool: "Bash", command: diagnostic, cwd: "/tmp/project" }),
      { profile: "guarded", workspaceRoot: "/tmp/project" },
    );
    assert.equal(result.autoResolve, true, diagnostic);
  }
});

test("guarded autonomy stops for destructive, elevated, and out-of-workspace work", () => {
  for (const command of [
    "rm -rf build",
    "sudo systemctl restart app",
    "git push origin main",
    "brew services restart originrouter",
  ]) {
    const result = evaluateAutonomyInteraction(
      permission({ tool: "Bash", command, cwd: "/tmp/project" }),
      { profile: "guarded", workspaceRoot: "/tmp/project" },
    );
    assert.equal(result.autoResolve, false, command);
  }
  const outside = evaluateAutonomyInteraction(
    permission({ tool: "Write", tool_input: { file_path: "/etc/hosts" } }),
    { profile: "guarded", workspaceRoot: "/tmp/project" },
  );
  assert.equal(outside.autoResolve, false);
  const extraNetwork = evaluateAutonomyInteraction(
    permission({
      tool: "command",
      command: "npm test",
      cwd: "/tmp/project",
      additional_permissions: { network: true },
    }),
    { profile: "guarded", workspaceRoot: "/tmp/project" },
  );
  assert.equal(extraNetwork.autoResolve, false);
});

test("guarded autonomy escalates indirect execution, outside reads, task, and network reads", () => {
  for (const payload of [
    { tool: "Bash", command: "env rm -rf /tmp/x", cwd: "/tmp/project" },
    { tool: "Bash", command: "npm exec evil-package", cwd: "/tmp/project" },
    { tool: "Bash", command: "npx evil-package", cwd: "/tmp/project" },
    { tool: "Bash", command: "./dangerous-script", cwd: "/tmp/project" },
    { tool: "Read", tool_input: { file_path: "/etc/passwd" } },
    { tool: "Task", prompt: "modify files" },
    { tool: "WebFetch", url: "http://127.0.0.1:7437/private" },
  ]) {
    const result = evaluateAutonomyInteraction(permission(payload), {
      profile: "guarded",
      workspaceRoot: "/tmp/project",
    });
    assert.equal(result.autoResolve, false, JSON.stringify(payload));
  }
});

test("unrestricted autonomy still requires real answers and secrets", () => {
  assert.equal(evaluateAutonomyInteraction({
    interactionId: "q1",
    kind: "questions",
    payload: { questions: [] },
  }, { profile: "unrestricted" }).autoResolve, false);
  assert.equal(evaluateAutonomyInteraction(permission(
    { tool: "command", command: "npm test" },
    { containsSecret: true },
  ), { profile: "unrestricted" }).autoResolve, false);
  assert.equal(evaluateAutonomyInteraction(permission({
    tool: "permissions",
    requested: { network: true },
  }), { profile: "unrestricted" }).autoResolve, true);
});

test("unrestricted autonomy answers only explicit binary continue questions", () => {
  const result = evaluateAutonomyInteraction({
    interactionId: "q1",
    kind: "questions",
    payload: {
      questions: [{
        id: "continue",
        multiple: false,
        options: [{ label: "Continue" }, { label: "Cancel" }],
      }],
    },
  }, { profile: "unrestricted" });
  assert.equal(result.autoResolve, true);
  assert.equal(result.action, "submit");
  assert.deepEqual(result.response.answers, { continue: ["Continue"] });

  const ambiguous = evaluateAutonomyInteraction({
    interactionId: "q2",
    kind: "questions",
    payload: {
      questions: [{
        id: "target",
        options: [{ label: "Staging" }, { label: "Production" }],
      }],
    },
  }, { profile: "unrestricted" });
  assert.equal(ambiguous.autoResolve, false);
});

test("resolveWithAutonomy bypasses the pending registry only when allowed", async () => {
  let requested = 0;
  let autoResolved = 0;
  const result = await resolveWithAutonomy({
    request: permission({ tool: "command", command: "git status", cwd: "/tmp/project" }),
    profile: "guarded",
    workspaceRoot: "/tmp/project",
    requestInteraction: async () => {
      requested += 1;
      return { action: "deny" };
    },
    onAutoResolved: async () => { autoResolved += 1; },
  });
  assert.equal(result.action, "allow");
  assert.equal(result.autoResolved, true);
  assert.equal(requested, 0);
  assert.equal(autoResolved, 1);
});

test("workspace policies restrict guarded decisions and a legacy shadow marker is enforced", async () => {
  let requested = 0;
  const workspacePolicy = {
    policy: {
      version: 2,
      id: "workspace-restrictions",
      defaults: { unmatched: "ask", parse_error: "ask", unknown: "ask" },
      rules: [{ id: "deny-git-read", effect: "deny", actions: ["vcs.read"] }],
    },
    revision: "workspace-revision",
    restrictionOnly: true,
    summary: { source: "workspace_restriction" },
  };
  const denied = await resolveWithAutonomy({
    request: permission({ tool: "command", command: "git status", cwd: "/tmp/project" }),
    profile: "guarded",
    workspaceRoot: "/tmp/project",
    workspaceApprovalPolicy: workspacePolicy,
    requestInteraction: async () => {
      requested += 1;
      return { action: "allow", user: true };
    },
  });
  assert.equal(denied.action, "deny");
  assert.equal(requested, 0);

  // The policy that still carries the old observation-mode marker is enforced
  // like any other: the rule allows the read, so nobody is asked.
  const legacy = await resolveWithAutonomy({
    request: permission({ tool: "Read", tool_input: { file_path: "README.md" } }),
    profile: "custom",
    workspaceRoot: "/tmp/project",
    approvalPolicy: {
      version: 2,
      id: "shadow-policy",
      metadata: { enforcement: "shadow" },
      rules: [{ id: "allow-read", effect: "allow", actions: ["fs.read"] }],
    },
    requestInteraction: async () => {
      requested += 1;
      return { action: "deny", user: true };
    },
  });
  assert.equal(legacy.action, "allow");
  assert.equal(legacy.autoResolved, true);
  assert.equal(requested, 0);
});

test("AI review allows routine work but never grants high-risk authority", async () => {
  let userRequests = 0;
  const allowReviewer = {
    review: async () => ({ decision: "allow", risk: "low", confidence: 0.98, reason: "bounded test command" }),
  };
  const routine = await resolveWithAutonomy({
    request: permission({ tool: "command", command: "git status", cwd: "/tmp/project" }),
    profile: "ai_review",
    workspaceRoot: "/tmp/project",
    runtime: "codex-app-server",
    aiReviewer: allowReviewer,
    requestInteraction: async () => { userRequests += 1; return { action: "deny" }; },
  });
  assert.equal(routine.action, "allow");
  assert.equal(routine.decisionSource, "ai_reviewer");
  assert.equal(userRequests, 0);

  const destructive = await resolveWithAutonomy({
    request: permission({ tool: "command", command: "rm -rf build", cwd: "/tmp/project" }),
    profile: "ai_review",
    workspaceRoot: "/tmp/project",
    aiReviewer: allowReviewer,
    requestInteraction: async () => { userRequests += 1; return { action: "deny", user: true }; },
  });
  assert.equal(destructive.user, true);
  assert.equal(userRequests, 1);
});

test("AI review template scopes can narrow an allow decision", async () => {
  let reviewedPolicy;
  const result = await resolveWithAutonomy({
    request: permission({ tool: "command", command: "git status", cwd: "/tmp/project" }),
    profile: "ai_review",
    workspaceRoot: "/tmp/project",
    aiReviewPolicy: {
      template_id: "ait_read_only",
      version: 3,
      content_hash: "b".repeat(64),
      allowed_scopes: ["read_tools"],
    },
    aiReviewer: {
      review: async ({ aiReviewPolicy }) => {
        reviewedPolicy = aiReviewPolicy;
        return { decision: "allow", risk: "low", confidence: 0.99 };
      },
    },
    requestInteraction: async () => ({ action: "deny", user: true }),
  });
  assert.equal(reviewedPolicy, undefined);
  assert.equal(result.user, true);
});

test("AI review can deny and falls back to the user when unavailable", async () => {
  const denied = await resolveWithAutonomy({
    request: permission({ tool: "command", command: "curl -X POST https://example.com", cwd: "/tmp/project" }),
    profile: "ai_review",
    workspaceRoot: "/tmp/project",
    aiReviewer: { review: async () => ({ decision: "deny", risk: "high", confidence: 0.9, reason: "unrelated mutation" }) },
    requestInteraction: async () => ({ action: "allow", user: true }),
  });
  assert.equal(denied.action, "deny");
  assert.equal(denied.autoResolved, true);

  const fallback = await resolveWithAutonomy({
    request: permission({ tool: "command", command: "git status", cwd: "/tmp/project" }),
    profile: "ai_review",
    workspaceRoot: "/tmp/project",
    aiReviewer: { review: async () => { throw new Error("offline"); } },
    requestInteraction: async () => ({ action: "allow", user: true }),
  });
  assert.equal(fallback.user, true);
});

test("AI review escalates uncertain, invalid, secret, and reviewer-high-risk requests", async () => {
  let reviewerCalls = 0;
  let userRequests = 0;
  const requestInteraction = async () => {
    userRequests += 1;
    return { action: "deny", user: true };
  };
  const base = {
    profile: "ai_review",
    workspaceRoot: "/tmp/project",
    requestInteraction,
  };

  const escalated = await resolveWithAutonomy({
    ...base,
    request: permission({ tool: "command", command: "git status", cwd: "/tmp/project" }),
    aiReviewer: {
      review: async () => {
        reviewerCalls += 1;
        return { decision: "escalate", risk: "medium", confidence: 0.5 };
      },
    },
  });
  assert.equal(escalated.user, true);

  const invalid = await resolveWithAutonomy({
    ...base,
    request: permission({ tool: "command", command: "git status", cwd: "/tmp/project" }),
    aiReviewer: { review: async () => ({ decision: "maybe", risk: "low" }) },
  });
  assert.equal(invalid.user, true);

  const reviewerHighRisk = await resolveWithAutonomy({
    ...base,
    request: permission({ tool: "command", command: "git status", cwd: "/tmp/project" }),
    aiReviewer: { review: async () => ({ decision: "allow", risk: "high", confidence: 0.7 }) },
  });
  assert.equal(reviewerHighRisk.user, true);

  const secretRequest = permission({ tool: "command", command: "git status", cwd: "/tmp/project" });
  secretRequest.containsSecret = true;
  const secret = await resolveWithAutonomy({
    ...base,
    request: secretRequest,
    aiReviewer: {
      review: async () => {
        reviewerCalls += 1;
        return { decision: "allow", risk: "low" };
      },
    },
  });
  assert.equal(secret.user, true);
  assert.equal(reviewerCalls, 1, "secret requests never leave the device for AI review");
  assert.equal(userRequests, 4);
});

test("AI allow requires a complete unconditional confident receipt", async () => {
  for (const overrides of [
    { confidence: .69 }, { confidence: NaN }, { confidence: 2 },
    { confidence: undefined }, { risk: "unknown" },
    { conditions: ["Only after backup"] }, { user_confirmation_required: true },
    { conditions: "Only after backup" }, { user_confirmation_required: "false" },
  ]) {
    const result = await resolveWithAutonomy({
      profile: "ai_review", workspaceRoot: "/tmp/project",
      request: permission({ tool: "command", command: "git status", cwd: "/tmp/project" }),
      requestInteraction: async () => ({ user: true, action: "deny" }),
      aiReviewer: { review: async () => ({ decision: "allow", risk: "low", confidence: .95, ...overrides }) },
    });
    assert.equal(result.user, true, JSON.stringify(overrides));
  }
});

test("changing modes while an AI review is in flight invalidates its authority", async () => {
  let release;
  let current = true;
  const review = new Promise((resolve) => { release = resolve; });
  const result = resolveWithAutonomy({
    profile: "ai_review", workspaceRoot: "/tmp/project",
    request: permission({ tool: "command", command: "git status", cwd: "/tmp/project" }),
    requestInteraction: async () => ({ user: true, action: "deny" }),
    aiReviewer: { review: () => review },
    isCurrent: () => current,
  });
  current = false;
  release({ decision: "allow", risk: "low", confidence: .99 });
  assert.equal((await result).user, true);
});

test("custom autonomy allows only explicitly selected scopes", () => {
  const edit = evaluateAutonomyInteraction(
    permission({ tool: "Edit", tool_input: { file_path: "src/app.js" } }),
    {
      profile: "custom",
      allowedScopes: ["workspace_edits"],
      workspaceRoot: "/tmp/project",
    },
  );
  const command = evaluateAutonomyInteraction(
    permission({ tool: "Bash", command: "git status", cwd: "/tmp/project" }),
    {
      profile: "custom",
      allowedScopes: ["workspace_edits"],
      workspaceRoot: "/tmp/project",
    },
  );
  assert.equal(edit.autoResolve, true);
  assert.equal(edit.scope, "workspace_edits");
  assert.equal(command.autoResolve, false);
  assert.equal(command.scope, "workspace_commands");

  const push = evaluateAutonomyInteraction(
    permission({ tool: "Bash", command: "git push origin main", cwd: "/tmp/project" }),
    {
      profile: "custom",
      allowedScopes: ["network_mutations"],
      workspaceRoot: "/tmp/project",
    },
  );
  const sudo = evaluateAutonomyInteraction(
    permission({ tool: "Bash", command: "sudo systemctl restart app", cwd: "/tmp/project" }),
    {
      profile: "custom",
      allowedScopes: ["network_mutations"],
      workspaceRoot: "/tmp/project",
    },
  );
  assert.equal(push.autoResolve, true);
  assert.equal(push.scope, "network_mutations");
  assert.equal(sudo.autoResolve, false);
  assert.equal(sudo.scope, "elevated_commands");
});

test("custom scope normalization drops unknown and duplicate values", () => {
  assert.deepEqual(
    normalizeAutonomyScopes("workspace_edits,unknown,workspace_edits,read_tools"),
    ["workspace_edits", "read_tools"],
  );
  assert.deepEqual(invalidAutonomyScopes("workspace_edits,typo,typo"), ["typo"]);
  assert.deepEqual(effectiveAutonomyScopes("guarded", ["destructive_commands"]), [
    "plan_continue",
    "read_tools",
    "workspace_edits",
    "workspace_commands",
  ]);
});

test("autonomy status is display-safe and profile normalization is strict", () => {
  assert.equal(normalizeAutonomyProfile("FULL", "manual"), "manual");
  const status = buildAutonomyStatusEvent({
    provider: "claude",
    runtime: "claude-sdk",
    profile: "guarded",
  });
  assert.equal(status.autonomyProfile, "guarded");
  assert.equal(status.availableAutonomyProfiles.length, 5);
  assert.deepEqual(status.allowedAutonomyScopes, [
    "plan_continue",
    "read_tools",
    "workspace_edits",
    "workspace_commands",
  ]);
  assert.equal(status.availableAutonomyScopes.length, 11);
});

test("guarded mode allows WebSearch and read-only device tools while blocking SSRF and mutating device tools", async () => {
  // WebSearch allowed via protectedApprovalPolicy (guarded) and read_tools (ai_review)
  const webSearchReq = permission({ tool: "WebSearch", query: "originrouter docs" });
  const webSearchGuarded = await resolveWithAutonomy({
    request: webSearchReq,
    profile: "guarded",
    workspaceRoot: "/tmp/project",
    requestInteraction: async () => ({ action: "deny", autoResolved: false }),
  });
  assert.equal(webSearchGuarded.autoResolved, true);
  assert.equal(webSearchGuarded.action, "allow");
  assert.equal(evaluateAutonomyInteraction(webSearchReq, { profile: "guarded", workspaceRoot: "/tmp/project" }).scope, "read_tools");

  // SSRF WebFetch stays blocked under guarded
  const webFetchReq = permission({ tool: "WebFetch", url: "http://127.0.0.1:7437/private" });
  const webFetchGuarded = await resolveWithAutonomy({
    request: webFetchReq,
    profile: "guarded",
    workspaceRoot: "/tmp/project",
    requestInteraction: async () => ({ action: "deny", autoResolved: false }),
  });
  assert.equal(webFetchGuarded.action, "deny");
  assert.equal(evaluateAutonomyInteraction(webFetchReq, { profile: "guarded", workspaceRoot: "/tmp/project" }).autoResolve, false);

  // Read-only device tools allowed under guarded & ai_review, manual asks
  for (const tool of [
    "originrouter.remote.list",
    "originrouter.scheduled.list",
    "originrouter.scheduled.history",
    "originrouter.remote.job_read",
  ]) {
    const req = permission({ tool, tool_input: {} });
    const guarded = await resolveWithAutonomy({
      request: req,
      profile: "guarded",
      workspaceRoot: "/tmp/project",
      requestInteraction: async () => ({ action: "deny", autoResolved: false }),
    });
    assert.equal(guarded.autoResolved, true, tool);
    assert.equal(guarded.action, "allow", tool);
    assert.equal(evaluateAutonomyInteraction(req, { profile: "guarded", workspaceRoot: "/tmp/project" }).scope, "read_tools", tool);
    assert.equal(evaluateAutonomyInteraction(req, { profile: "manual", workspaceRoot: "/tmp/project" }).autoResolve, false, tool);
  }

  // Local systemctl status must NOT be reclassified into read_tools
  const systemctlScope = evaluateAutonomyInteraction(
    permission({ tool: "Bash", command: "systemctl status nginx", cwd: "/tmp/project" }),
    { profile: "guarded", workspaceRoot: "/tmp/project" },
  );
  assert.notEqual(systemctlScope.scope, "read_tools");

  // Mutating device tools stay blocked under guarded
  for (const payload of [
    { tool: "originrouter.remote.exec", tool_input: { target: { host: "example.com", port: 22 }, command: "rm -rf /tmp/foo", cwd: "/srv" } },
    { tool: "originrouter.remote.job_kill", tool_input: { target: { host: "example.com", port: 22 }, jobId: "j1" } },
    { tool: "originrouter.scheduled.save", tool_input: { task: { name: "nightly" } } },
  ]) {
    const req = permission(payload);
    const guarded = await resolveWithAutonomy({
      request: req,
      profile: "guarded",
      workspaceRoot: "/tmp/project",
      requestInteraction: async () => ({ action: "deny", autoResolved: false }),
    });
    assert.equal(guarded.autoResolved ?? false, false, JSON.stringify(payload));
  }
});
