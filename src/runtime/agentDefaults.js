import path from "node:path";

import { normalizeAiReviewPolicySnapshot, aiReviewPolicyFromPayload } from "./aiReviewPolicy.js";
import {
  invalidAutonomyScopes,
  normalizeAutonomyProfile,
  normalizeAutonomyScopes,
} from "./agentAutonomyPolicy.js";
import {
  readApprovalPolicy,
  resolveApprovalPolicySelection,
  saveApprovalPolicy,
} from "./approvalPolicyStore.js";

export const AGENT_DEFAULT_RUNTIMES = Object.freeze(["claude", "codex", "agy"]);
export const DEFAULT_AGENT_RUNTIME = "claude";
export const DEFAULT_AGENT_PERMISSION_PROFILE = "manual";

const RUNTIME_IDS = new Set(AGENT_DEFAULT_RUNTIMES);

export function normalizeAgentDefaultRuntime(value, fallback = DEFAULT_AGENT_RUNTIME) {
  const normalized = String(value || "").trim().toLowerCase();
  return RUNTIME_IDS.has(normalized) ? normalized : fallback;
}

export function requireAgentDefaultRuntime(value) {
  const normalized = normalizeAgentDefaultRuntime(value, "");
  if (!normalized) {
    const error = new Error("default agent runtime must be claude, codex, or agy");
    error.code = "UNSUPPORTED_AGENT";
    throw error;
  }
  return normalized;
}

export function agentDefaultsFromConfig(config) {
  const raw = config?.agent?.defaults;
  const runtime = normalizeAgentDefaultRuntime(raw?.runtime);
  const permissionProfile = normalizeAutonomyProfile(
    raw?.permissionProfile ?? raw?.permission_profile,
    DEFAULT_AGENT_PERMISSION_PROFILE,
  );
  let aiReviewPolicy = null;
  if (permissionProfile === "ai_review" && raw?.aiReviewPolicy) {
    try {
      aiReviewPolicy = normalizeAiReviewPolicySnapshot(raw.aiReviewPolicy);
    } catch {
      aiReviewPolicy = null;
    }
  }
  const approvalPolicyId = permissionProfile === "custom"
    ? String(raw?.approvalPolicyId ?? raw?.approval_policy_id ?? "").trim()
    : "";
  const approvalPolicyName = permissionProfile === "custom"
    ? String(raw?.approvalPolicyName ?? raw?.approval_policy_name ?? "").trim()
    : "";
  const approvalPolicyRevision = permissionProfile === "custom"
    ? String(raw?.approvalPolicyRevision ?? raw?.approval_policy_revision ?? "").trim().toLowerCase()
    : "";
  const allowedScopes = permissionProfile === "custom" && !approvalPolicyId
    ? normalizeAutonomyScopes(raw?.allowedScopes ?? raw?.allowed_scopes)
    : [];
  return {
    runtime,
    permissionProfile,
    aiReviewPolicy,
    approvalPolicyId,
    approvalPolicyName,
    approvalPolicyRevision,
    allowedScopes,
  };
}

export function agentDefaultsSnapshotFromConfig(config) {
  const defaults = agentDefaultsFromConfig(config);
  return {
    configured: true,
    runtime: defaults.runtime,
    permission_profile: defaults.permissionProfile,
    ai_review_template_id: defaults.aiReviewPolicy?.template_id || "",
    ai_review_template_name: defaults.aiReviewPolicy?.name || "",
    ai_review_content_hash: defaults.aiReviewPolicy?.content_hash || "",
    approval_policy_id: defaults.approvalPolicyId,
    approval_policy_name: defaults.approvalPolicyName,
    approval_policy_revision: defaults.approvalPolicyRevision,
    allowed_scopes: defaults.allowedScopes,
  };
}

export function setAgentDefaults(config, payload = {}, { stateDir, deviceId } = {}) {
  const runtime = requireAgentDefaultRuntime(
    payload?.runtime ?? config?.agent?.defaults?.runtime ?? DEFAULT_AGENT_RUNTIME,
  );
  const preserveExistingPermission = Boolean(
    payload?.preserveExistingPermission ?? payload?.preserve_existing_permission,
  );
  if (preserveExistingPermission) {
    const existing = agentDefaultsFromConfig(config);
    return {
      ...(config || {}),
      agent: {
        ...(config?.agent || {}),
        defaults: {
          runtime,
          permissionProfile: existing.permissionProfile,
          ...(existing.aiReviewPolicy ? { aiReviewPolicy: existing.aiReviewPolicy } : {}),
          ...(existing.approvalPolicyId ? {
            approvalPolicyId: existing.approvalPolicyId,
            approvalPolicyName: existing.approvalPolicyName,
            approvalPolicyRevision: existing.approvalPolicyRevision,
          } : {}),
          ...(existing.allowedScopes.length ? { allowedScopes: existing.allowedScopes } : {}),
        },
      },
    };
  }
  const permissionProfile = normalizeAutonomyProfile(
    payload?.permissionProfile ?? payload?.permission_profile ?? DEFAULT_AGENT_PERMISSION_PROFILE,
    "",
  );
  if (!permissionProfile) {
    const error = new Error("Invalid permission handling mode");
    error.code = "AUTONOMY_PROFILE_INVALID";
    throw error;
  }
  const rawScopes = payload?.allowedScopes ?? payload?.allowed_scopes ?? [];
  if (!Array.isArray(rawScopes) || invalidAutonomyScopes(rawScopes).length) {
    const error = new Error("Invalid permission handling scope");
    error.code = "AUTONOMY_SCOPE_INVALID";
    throw error;
  }

  let aiReviewPolicy = null;
  let approvalPolicyId = "";
  let approvalPolicyName = "";
  let approvalPolicyRevision = "";
  let allowedScopes = [];

  if (permissionProfile === "ai_review") {
    aiReviewPolicy = aiReviewPolicyFromPayload(payload, { required: true });
    const targetDeviceId = String(aiReviewPolicy?.applicability?.device_id || "").trim();
    if (targetDeviceId && deviceId && targetDeviceId !== deviceId) {
      const error = new Error("The AI approval template does not apply to this device.");
      error.code = "AI_REVIEW_POLICY_NOT_APPLICABLE";
      throw error;
    }
  } else if (permissionProfile === "custom") {
    const bundle = payload?.policyBundle ?? payload?.policy_bundle;
    const requestedPolicyId = String(
      payload?.policyId ?? payload?.policy_id ?? bundle?.id ?? bundle?.content?.id ?? "",
    ).trim();
    const scopes = normalizeAutonomyScopes(rawScopes);
    if (requestedPolicyId === "protected") {
      const compiled = readApprovalPolicy("protected", { stateDir });
      approvalPolicyId = compiled.policy.id;
      approvalPolicyName = String(compiled.policy.name || compiled.policy.id).trim();
      approvalPolicyRevision = compiled.revision;
    } else if (bundle || requestedPolicyId || payload?.policyReference) {
      let compiled = resolveApprovalPolicySelection(payload, { stateDir });
      if (!compiled) {
        const error = new Error("An approval policy is required for custom permission mode.");
        error.code = "APPROVAL_POLICY_REQUIRED";
        throw error;
      }
      if (compiled.summary?.source === "file" && compiled.policy.id !== "protected") {
        compiled = saveApprovalPolicy(compiled.policy, { stateDir });
      }
      approvalPolicyId = compiled.policy.id;
      approvalPolicyName = String(compiled.policy.name || compiled.policy.id).trim();
      approvalPolicyRevision = compiled.revision;
    } else if (scopes.length) {
      allowedScopes = scopes;
    } else {
      const error = new Error("An approval policy or scope list is required for custom permission mode.");
      error.code = "APPROVAL_POLICY_REQUIRED";
      throw error;
    }
  }

  return {
    ...(config || {}),
    agent: {
      ...(config?.agent || {}),
      defaults: {
        runtime,
        permissionProfile,
        ...(aiReviewPolicy ? { aiReviewPolicy } : {}),
        ...(approvalPolicyId ? {
          approvalPolicyId,
          approvalPolicyName,
          approvalPolicyRevision,
        } : {}),
        ...(allowedScopes.length ? { allowedScopes } : {}),
      },
    },
  };
}

function aiReviewApplicableToSession(policy, { deviceId, cwd, workspaceId } = {}) {
  const applicability = policy?.applicability;
  if (!applicability || typeof applicability !== "object") return { ok: true };
  if (applicability.device_id && deviceId && applicability.device_id !== deviceId) {
    return { ok: false, reason: "device default AI approval template targets a different device" };
  }
  if (applicability.workspace_reference) {
    const ref = String(applicability.workspace_reference).trim();
    const resolvedCwd = cwd ? path.resolve(cwd) : "";
    if (ref && ref !== workspaceId && ref !== cwd && ref !== resolvedCwd) {
      return { ok: false, reason: `device default AI approval template only applies to workspace '${ref}'` };
    }
  }
  return { ok: true };
}

export function resolveDefaultAgentAutonomy(config, { stateDir, deviceId, cwd, workspaceId } = {}) {
  const defaults = agentDefaultsFromConfig(config);
  const fallback = (warning = "") => ({
    profile: DEFAULT_AGENT_PERMISSION_PROFILE,
    allowedScopes: [],
    approvalPolicy: null,
    aiReviewPolicy: null,
    source: "builtin_default",
    warning,
  });

  if (["manual", "guarded", "unrestricted"].includes(defaults.permissionProfile)) {
    return {
      profile: defaults.permissionProfile,
      allowedScopes: [],
      approvalPolicy: null,
      aiReviewPolicy: null,
      source: config?.agent?.defaults ? "device_default" : "builtin_default",
      warning: "",
    };
  }

  if (defaults.permissionProfile === "ai_review") {
    if (!defaults.aiReviewPolicy) {
      return fallback("device default AI approval template is missing or invalid; falling back to manual.");
    }
    const check = aiReviewApplicableToSession(defaults.aiReviewPolicy, { deviceId, cwd, workspaceId });
    if (!check.ok) {
      return fallback(`${check.reason}; falling back to manual.`);
    }
    return {
      profile: "ai_review",
      allowedScopes: [],
      approvalPolicy: null,
      aiReviewPolicy: defaults.aiReviewPolicy,
      source: "device_default",
      warning: "",
    };
  }

  if (defaults.permissionProfile === "custom") {
    if (defaults.approvalPolicyId) {
      try {
        const compiled = readApprovalPolicy(defaults.approvalPolicyId, { stateDir });
        return {
          profile: "custom",
          allowedScopes: [],
          approvalPolicy: compiled,
          aiReviewPolicy: null,
          source: "device_default",
          warning: "",
        };
      } catch (error) {
        return fallback(
          `device default approval policy '${defaults.approvalPolicyId}' could not be loaded (${error?.message || "missing"}); falling back to manual.`,
        );
      }
    }
    if (defaults.allowedScopes.length) {
      return {
        profile: "custom",
        allowedScopes: defaults.allowedScopes,
        approvalPolicy: null,
        aiReviewPolicy: null,
        source: "device_default",
        warning: "",
      };
    }
    return fallback("device default custom permission mode has no policy configured; falling back to manual.");
  }

  return fallback();
}
