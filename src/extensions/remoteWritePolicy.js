import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { contextError } from "../context/staticScanner.js";
import { atomicWriteFileSync } from "../utils/atomicFile.js";

export const REMOTE_WRITE_POLICIES = Object.freeze([
  "e2ee_trusted",
  "verified_only",
  "direct_only",
]);

export const DEFAULT_REMOTE_WRITE_POLICY = "e2ee_trusted";

function policyPath(stateDir) {
  return join(stateDir, "extensions", "policy.json");
}

function auditLogPath(stateDir) {
  return join(stateDir, "extensions", "control-audit.jsonl");
}

export function readRemoteWritePolicy(stateDir) {
  if (!stateDir) return DEFAULT_REMOTE_WRITE_POLICY;
  const file = policyPath(stateDir);
  if (!existsSync(file)) return DEFAULT_REMOTE_WRITE_POLICY;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const value = parsed?.remoteWritePolicy;
    if (REMOTE_WRITE_POLICIES.includes(value)) return value;
  } catch {}
  return DEFAULT_REMOTE_WRITE_POLICY;
}

export function writeRemoteWritePolicy(stateDir, policy) {
  if (!REMOTE_WRITE_POLICIES.includes(policy)) {
    throw contextError(400, "invalid_remote_write_policy");
  }
  if (!stateDir) return policy;
  const file = policyPath(stateDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(
    file,
    JSON.stringify(
      { remoteWritePolicy: policy, updatedAt: new Date().toISOString() },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  return policy;
}

/**
 * Append a redacted audit record for sensitive control-plane writes.
 * Never logs raw secret values (API keys, env values, header values).
 */
export function appendControlAudit(stateDir, entry) {
  if (!stateDir) return;
  try {
    const file = auditLogPath(stateDir);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const record = {
      timestamp: new Date().toISOString(),
      action: String(entry?.action || "unknown"),
      tier: entry?.tier ?? null,
      remote: Boolean(entry?.remote),
      sourceDeviceId: entry?.sourceDeviceId ? String(entry.sourceDeviceId) : null,
      target: entry?.target ? String(entry.target) : null,
      outcome: String(entry?.outcome || "ok"),
      reason: entry?.reason ? String(entry.reason) : null,
    };
    appendFileSync(file, JSON.stringify(record) + "\n", { mode: 0o600 });
  } catch {}
}

/**
 * Enforce the four-tier security matrix for remote E2EE v2 writes.
 *
 * - Direct local RPC (`remote === false`) is always permitted.
 * - `direct_only`: blocks remote writes (Tier 1 & Tier 2) with `direct_required`.
 * - `verified_only`: requires `verifyTrustedPeer(sourceDeviceId) === true` for
 *   Tier 2 writes (and policy changes), otherwise throws `verified_device_required`.
 * - `e2ee_trusted` (default): permits authenticated E2EE v2 peers.
 */
export async function assertRemoteWriteAllowed({
  stateDir,
  tier,
  remote = false,
  sourceDeviceId = "",
  verifyTrustedPeer = null,
  action = "unknown",
  target = null,
}) {
  if (!remote) return;
  const policy = readRemoteWritePolicy(stateDir);
  if (policy === "direct_only") {
    appendControlAudit(stateDir, {
      action,
      tier,
      remote,
      sourceDeviceId,
      target,
      outcome: "denied",
      reason: "direct_required",
    });
    throw contextError(403, "direct_required");
  }
  if (policy === "verified_only" && tier >= 2) {
    const verified = typeof verifyTrustedPeer === "function"
      ? await verifyTrustedPeer(sourceDeviceId)
      : false;
    if (!verified) {
      appendControlAudit(stateDir, {
        action,
        tier,
        remote,
        sourceDeviceId,
        target,
        outcome: "denied",
        reason: "verified_device_required",
      });
      throw contextError(403, "verified_device_required");
    }
  }
}
