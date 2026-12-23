import { resolveWithAutonomy } from "../runtime/agentAutonomyPolicy.js";
import { aiReviewPolicyFromEnvironment } from "../runtime/aiReviewPolicy.js";
import { readApprovalPolicy } from "../runtime/approvalPolicyStore.js";
import { resolveCollaborationPermissionSnapshot } from "./collaborationPermissionSnapshot.js";

const ASK = Symbol("originrouter-supervisor-ask");

function text(value, maxLength = 4096) {
  return String(value ?? "").trim().slice(0, maxLength);
}

function evidence(name, profile, result) {
  const effect = result === ASK ? "ask" : result?.action === "deny" ? "deny" : "allow";
  return {
    name,
    profile,
    effect,
    reason: result === ASK ? "user_confirmation_required" : text(result?.reason, 256),
    scope: text(result?.scope, 64) || null,
    decision_source: text(result?.decisionSource, 64) || null,
  };
}

export class CollaborationApprovalSupervisor {
  constructor({ stateDir = "", aiReviewer = null } = {}) {
    this.stateDir = stateDir;
    this.aiReviewer = aiReviewer;
  }

  async evaluateLayer({ request, profile, policyId, workspaceRoot, runtime, policySnapshot = null }) {
    const selected = policySnapshot ? resolveCollaborationPermissionSnapshot(policySnapshot) : null;
    if (selected && selected.profile !== profile) {
      throw Object.assign(new Error("The saved Session permission does not match its profile."), { code: "COLLABORATION_PERMISSION_SNAPSHOT_INVALID" });
    }
    return resolveWithAutonomy({
      request,
      profile,
      workspaceRoot,
      runtime,
      stateDir: this.stateDir,
      approvalPolicy: selected?.approvalPolicy || (profile === "custom" && policyId
        ? readApprovalPolicy(policyId, { stateDir: this.stateDir })
        : null),
      aiReviewer: this.aiReviewer,
      aiReviewPolicy: selected?.aiReviewPolicy || (profile === "ai_review" ? aiReviewPolicyFromEnvironment() : null),
      requestInteraction: async () => ASK,
    });
  }

  async evaluate({ request, agent, run, workspaceRoot, sessionPermissionSnapshot = null }) {
    const agentProfile = text(agent?.permission_profile, 64) || "manual";
    const sessionProfile = text(run?.supervisor_permission_profile, 64) || "guarded";
    const common = { request, workspaceRoot, runtime: agent?.runtime };
    const agentPolicyId = text(agent?.approval_policy_id, 64);
    const sessionPolicyId = text(run?.supervisor_policy_id, 64);
    const sameLayer = agentProfile === sessionProfile && agentPolicyId === sessionPolicyId;
    const applicability = sessionPermissionSnapshot?.aiReviewPolicy?.applicability || {};
    const applicable = (!applicability.device_id || applicability.device_id === agent?.device_id)
      && (!applicability.workspace_reference || [agent?.workspace_id, workspaceRoot].includes(applicability.workspace_reference));
    const evaluateAgent = () => this.evaluateLayer({
      ...common,
      profile: agentProfile,
      policyId: agent?.approval_policy_id,
    });
    let agentResult;
    let sessionResult;
    if (sameLayer && agentProfile === "ai_review"
        && (!sessionPermissionSnapshot || sessionPermissionSnapshot.profile === "ai_review")) {
      if (sessionPermissionSnapshot && !applicable) {
        // The locked review policy does not cover this device or workspace,
        // so the Session layer asks while the Agent layer reviews as usual.
        agentResult = await evaluateAgent();
        sessionResult = ASK;
      } else {
        // One review serves both layers. With a locked snapshot that review
        // must use the snapshot, never the live environment policy; a
        // stricter live policy takes effect by refreshing the Session's
        // approval, which replaces the snapshot.
        agentResult = await this.evaluateLayer({
          ...common,
          profile: "ai_review",
          policyId: agent?.approval_policy_id,
          policySnapshot: sessionPermissionSnapshot,
        });
        sessionResult = agentResult;
      }
    } else if (sameLayer && !sessionPermissionSnapshot) {
      // Identical non-AI layers resolve deterministically to the same answer.
      agentResult = await evaluateAgent();
      sessionResult = agentResult;
    } else {
      agentResult = await evaluateAgent();
      sessionResult = !applicable ? ASK : await this.evaluateLayer({
        ...common,
        profile: sessionProfile,
        policyId: run?.supervisor_policy_id,
        policySnapshot: sessionPermissionSnapshot,
      });
    }
    const layers = [
      evidence("agent", agentProfile, agentResult),
      evidence("session", sessionProfile, sessionResult),
    ];
    const denied = layers.find((layer) => layer.effect === "deny");
    const asks = layers.some((layer) => layer.effect === "ask");
    const effect = denied ? "deny" : asks ? "ask" : "allow";
    const sourceResult = layers[0].effect === effect ? agentResult : sessionResult;
    return {
      effect,
      layers,
      action: effect === "ask" ? null : effect,
      response: effect === "ask" ? null : {
        ...(sourceResult?.response || {}),
        remember_for_session: false,
        originrouter_supervised: true,
      },
      reason: denied?.reason || (asks ? "user_confirmation_required" : "agent_and_session_policy_allow"),
    };
  }
}
