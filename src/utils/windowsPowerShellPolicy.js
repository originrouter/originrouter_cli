import { execFileSync } from "node:child_process";
import { platform } from "node:os";

export const BLOCKING_EXECUTION_POLICIES = Object.freeze(["Restricted", "AllSigned", "Undefined"]);
export const PERMISSIVE_EXECUTION_POLICIES = Object.freeze(["RemoteSigned", "Unrestricted", "Bypass"]);

const policyNames = new Map(
  [...BLOCKING_EXECUTION_POLICIES, ...PERMISSIVE_EXECUTION_POLICIES]
    .map((policy) => [policy.toLowerCase(), policy]),
);
const scopeNames = new Map(
  ["MachinePolicy", "UserPolicy", "Process", "CurrentUser", "LocalMachine"]
    .map((scope) => [scope.toLowerCase(), scope]),
);
const noPolicy = Object.freeze({ applicable: false, effective: null, scopes: Object.freeze({}), blocksLocalScripts: false, gpoLocked: false });
let cachedPolicy;

function normalizePolicy(policy) {
  return typeof policy === "string" ? policyNames.get(policy.trim().toLowerCase()) ?? null : null;
}

export function parsePowerShellPolicyOutput(output) {
  const scopes = {};
  let effective = null;
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const match = /^\s*(\w+)\s*=\s*(\w+)\s*$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const policy = normalizePolicy(match[2]);
    if (key === "effective") effective = policy;
    else if (scopeNames.has(key) && policy) scopes[scopeNames.get(key)] = policy;
  }
  return { effective, scopes };
}

export function classifyPowerShellExecutionPolicy(effective, scopes = {}) {
  effective = normalizePolicy(effective);
  scopes = Object.fromEntries(Object.entries(scopes).map(([scope, policy]) => [scope, normalizePolicy(policy)]));
  const gpoPolicies = ["Restricted", "AllSigned"];
  return {
    effective,
    scopes,
    blocksLocalScripts: BLOCKING_EXECUTION_POLICIES.includes(effective),
    gpoLocked: gpoPolicies.includes(scopes.MachinePolicy) || gpoPolicies.includes(scopes.UserPolicy),
  };
}

export function readWindowsPowerShellPolicy({ currentPlatform = platform(), exec = execFileSync, useCache = true } = {}) {
  const usesRealExec = exec === execFileSync;
  if (currentPlatform !== "win32" || (process.platform !== "win32" && usesRealExec)) return noPolicy;
  if (usesRealExec && useCache && cachedPolicy) return cachedPolicy;

  let policy;
  try {
    const output = exec("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      'Get-ExecutionPolicy -List | ForEach-Object { "$($_.Scope)=$($_.ExecutionPolicy)" }; Write-Output "Effective=$(Get-ExecutionPolicy)"',
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3_000, windowsHide: true });
    const { effective, scopes } = parsePowerShellPolicyOutput(output);
    policy = { applicable: true, ...classifyPowerShellExecutionPolicy(effective, scopes) };
  } catch (error) {
    policy = { ...noPolicy, applicable: true, errorCode: error?.code || null };
  }
  if (usesRealExec) cachedPolicy = policy;
  return policy;
}

export function enableCurrentUserRemoteSignedPolicy({ currentPlatform = platform(), exec = execFileSync } = {}) {
  if (currentPlatform !== "win32") {
    return { ok: true, policy: { applicable: false, blocksLocalScripts: false, gpoLocked: false } };
  }

  let error = null;
  try {
    exec("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force",
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000, windowsHide: true });
  } catch (cause) {
    error = String(cause?.stderr || cause?.message || cause).trim();
  }

  cachedPolicy = undefined;
  const policy = readWindowsPowerShellPolicy({ currentPlatform, exec, useCache: false });
  return { ok: error === null && !policy.blocksLocalScripts, policy, error };
}

export function resetWindowsPowerShellPolicyCacheForTest() {
  cachedPolicy = undefined;
}
