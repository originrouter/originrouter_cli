import { execFileSync, spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, platform as currentPlatform } from "node:os";
import { join, posix as posixPath, win32 as win32Path } from "node:path";
import { fileURLToPath } from "node:url";

// Remote Agents must never discover an OS privacy prompt only after their
// process has been detached. This module separates genuine OS privacy/mount
// readiness from app-level workspace trust, and never calls blocking fs probes
// inside the daemon event loop when a prompt could hang.

const MACOS_FDA_SETTINGS_HINT = "系统设置 → 隐私与安全性 → 完全磁盘访问权限";
const MACOS_FILES_SETTINGS_HINT = "系统设置 → 隐私与安全性 → 文件与文件夹（或完全磁盘访问权限）";
const WINDOWS_CFA_SETTINGS_HINT = "Windows 安全中心 → 病毒和威胁防护 → 勒索软件防护 → 允许应用通过受控文件夹访问";

const MACOS_FDA_ONLY_RELATIVE_DIRS = Object.freeze([
  ["Library/Mail", "Mail"],
  ["Library/Messages", "Messages"],
  ["Library/Safari", "Safari"],
  ["Library/Calendars", "Calendars"],
  ["Library/Contacts", "Contacts"],
  ["Library/Reminders", "Reminders"],
]);

const MACOS_TCC_PROTECTED_ROOTS = Object.freeze([
  ["Desktop", "Desktop", "darwin:desktop"],
  ["Documents", "Documents", "darwin:documents"],
  ["Downloads", "Downloads", "darwin:downloads"],
  ["Library/Mobile Documents", "iCloud Drive", "darwin:icloud"],
  ["Library/CloudStorage", "a cloud-storage provider folder", "darwin:cloudstorage"],
]);

const LINUX_INTERACTIVE_FS_TYPES = new Set([
  "fuse.gvfsd-fuse",
  "autofs",
  "cifs",
  "smb3",
  "sshfs",
  "nfs",
  "nfs4",
]);

const WINDOWS_CFA_POLICY_KEY = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\\Windows Defender Exploit Guard\\Controlled Folder Access";
const WINDOWS_CFA_LOCAL_KEY = "HKLM\\SOFTWARE\\Microsoft\\Windows Defender\\Windows Defender Exploit Guard\\Controlled Folder Access";

const DEFAULT_PROBE_SCRIPT_PATH = fileURLToPath(
  new URL("../../scripts/workspace-access-probe.cjs", import.meta.url),
);

const FDA_CACHE_TTL_MS = 60_000;
const CFA_CACHE_TTL_MS = 60_000;
const PROC_MOUNTS_CACHE_TTL_MS = 30_000;

let cachedFda = null; // { value: boolean, expiresAt: number }
let cachedCfa = null; // { value: object, expiresAt: number }
let cachedProcMounts = null; // { entries: Array<{ mountPoint: string, fsType: string }>, expiresAt: number }

export function invalidateMacosFullDiskAccessCache() {
  cachedFda = null;
}

export function canonicalRuntimeSubject(execPath = process.execPath) {
  const raw = String(execPath || "").trim();
  if (!raw) return "";
  try {
    return realpathSync.native(raw);
  } catch {
    return raw;
  }
}

function normalized(value, pathApi, { foldCase = false } = {}) {
  const text = String(value || "").trim();
  if (!text) return "";
  const result = pathApi.normalize(text);
  return foldCase ? result.toLowerCase() : result;
}

function within(path, parent, pathApi, options) {
  const value = normalized(path, pathApi, options);
  const root = normalized(parent, pathApi, options);
  return Boolean(value && root && (value === root || value.startsWith(`${root}${pathApi.sep}`) || root === pathApi.sep && value.startsWith(pathApi.sep)));
}

function isMacosFdaOnlyPath(path, homeDirectory) {
  return MACOS_FDA_ONLY_RELATIVE_DIRS.find(([relative]) => (
    within(path, posixPath.join(homeDirectory, relative), posixPath)
  )) || null;
}

function blocked({
  platform,
  code,
  summary,
  action,
  reasonCategory = "os_denied",
  scopeId = null,
  osSettingsHint = null,
  fdaGranted = false,
}) {
  return {
    status: "blocked",
    remote_eligible: false,
    platform,
    code,
    summary,
    action,
    reason_category: reasonCategory,
    scope_id: scopeId,
    os_settings_hint: osSettingsHint,
    fda_granted: Boolean(fdaGranted),
  };
}

function ready(platform, { scopeId = null, fdaGranted = false } = {}) {
  return {
    status: "ready",
    remote_eligible: true,
    platform,
    code: null,
    summary: "The workspace is suitable for unattended Agent launches.",
    action: null,
    reason_category: "none",
    scope_id: scopeId,
    os_settings_hint: null,
    fda_granted: Boolean(fdaGranted),
  };
}

function authorizationRequired({
  platform,
  code,
  summary,
  action,
  reasonCategory = "os_prompt",
  scopeId = null,
  osSettingsHint = null,
  fdaGranted = false,
}) {
  return {
    status: "requires_local_authorization",
    remote_eligible: false,
    platform,
    code,
    summary,
    action,
    reason_category: reasonCategory,
    scope_id: scopeId,
    os_settings_hint: osSettingsHint,
    fda_granted: Boolean(fdaGranted),
  };
}

const TARGET_AUTHORIZATION_ACTION = "Run `originrouter remote workspace authorize <path>` on the target device. Physical access is needed only if the operating system asks for interactive approval.";

/**
 * Silent, prompt-free Full Disk Access detection on macOS.
 * Only returning `true` when openSync succeeds with a valid fd (Fail-Closed).
 * Never treats ENOENT or any other error as granted.
 */
export function detectMacosFullDiskAccess({
  force = false,
  now = Date.now,
  open = openSync,
  close = closeSync,
  homeDirectory = homedir(),
  platformName = currentPlatform(),
} = {}) {
  const platform = String(platformName || "").toLowerCase();
  if (platform !== "darwin") return false;
  const canUseCache = open === openSync
    && close === closeSync
    && now === Date.now
    && homeDirectory === homedir()
    && platform === String(currentPlatform() || "").toLowerCase();
  const currentTime = now();
  if (canUseCache && !force && cachedFda && cachedFda.expiresAt > currentTime) {
    return cachedFda.value;
  }
  const candidates = [
    posixPath.join(homeDirectory, "Library/Application Support/com.apple.TCC/TCC.db"),
    "/Library/Application Support/com.apple.TCC/TCC.db",
  ];
  let granted = false;
  for (const candidate of candidates) {
    try {
      const fd = open(candidate, fsConstants.O_RDONLY);
      try { close(fd); } catch {}
      granted = true;
      break;
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      granted = false;
      break;
    }
  }
  if (canUseCache) {
    cachedFda = { value: granted, expiresAt: currentTime + FDA_CACHE_TTL_MS };
  }
  return granted;
}

function parseRegDwordValue(output, valueName) {
  const escaped = valueName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = String(output || "").match(new RegExp(`${escaped}\\s+REG_DWORD\\s+0x([0-9a-f]+)`, "i"));
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 16);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseRegValueNames(output) {
  const values = [];
  for (const rawLine of String(output || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^HKEY_/i.test(line)) continue;
    const match = line.match(/^(.+?)\s+REG_[A-Z_]+\s+/i);
    if (match && match[1].trim()) values.push(match[1].trim());
  }
  return values;
}

function safeRegQuery(execFileSyncFn, args) {
  try {
    return execFileSyncFn("reg", ["query", ...args], {
      timeout: 1500,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

/**
 * Query Windows Defender Controlled Folder Access state via registry.
 * Only EnableControlledFolderAccess == 1 counts as enabled (0 = off, 2 = audit).
 */
export function detectWindowsCfaState({
  force = false,
  platformName = currentPlatform(),
  execFileSyncFn = execFileSync,
} = {}) {
  const disabled = { enabled: false, mode: 0, protectedFolders: [], allowedApplications: [] };
  const platform = String(platformName || "").toLowerCase();
  if (platform !== "win32") return disabled;
  const canUseCache = execFileSyncFn === execFileSync
    && platform === String(currentPlatform() || "").toLowerCase();
  const currentTime = Date.now();
  if (canUseCache && !force && cachedCfa && cachedCfa.expiresAt > currentTime) {
    return cachedCfa.value;
  }

  let mode = null;
  let activeKey = WINDOWS_CFA_POLICY_KEY;
  const policyOutput = safeRegQuery(execFileSyncFn, [WINDOWS_CFA_POLICY_KEY, "/v", "EnableControlledFolderAccess"]);
  if (policyOutput != null) {
    mode = parseRegDwordValue(policyOutput, "EnableControlledFolderAccess");
  }
  if (mode == null) {
    activeKey = WINDOWS_CFA_LOCAL_KEY;
    const localOutput = safeRegQuery(execFileSyncFn, [WINDOWS_CFA_LOCAL_KEY, "/v", "EnableControlledFolderAccess"]);
    if (localOutput != null) {
      mode = parseRegDwordValue(localOutput, "EnableControlledFolderAccess");
    }
  }
  const normalizedMode = mode == null ? 0 : mode;
  const enabled = normalizedMode === 1;
  let protectedFolders = [];
  let allowedApplications = [];
  if (enabled) {
    const foldersOutput = safeRegQuery(execFileSyncFn, [`${activeKey}\\ProtectedFolders`]);
    if (foldersOutput != null) protectedFolders = parseRegValueNames(foldersOutput);
    const appsOutput = safeRegQuery(execFileSyncFn, [`${activeKey}\\AllowedApplications`]);
    if (appsOutput != null) allowedApplications = parseRegValueNames(appsOutput);
  }
  const result = { enabled, mode: normalizedMode, protectedFolders, allowedApplications };
  if (canUseCache) {
    cachedCfa = { value: result, expiresAt: currentTime + CFA_CACHE_TTL_MS };
  }
  return result;
}

function isExecPathAllowedByWindowsCfa(execPath, allowedApplications = []) {
  const candidate = normalized(execPath, win32Path, { foldCase: true });
  if (!candidate) return false;
  return allowedApplications.some((item) => normalized(item, win32Path, { foldCase: true }) === candidate);
}

function unescapeMountField(value) {
  return String(value || "").replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
}

export function parseProcMounts(content) {
  const entries = [];
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    entries.push({
      mountPoint: unescapeMountField(parts[1]),
      fsType: String(parts[2] || "").toLowerCase(),
    });
  }
  return entries;
}

function getProcMounts({ readFileSyncFn = readFileSync } = {}) {
  const canUseCache = readFileSyncFn === readFileSync;
  const now = Date.now();
  if (canUseCache && cachedProcMounts && cachedProcMounts.expiresAt > now) {
    return cachedProcMounts.entries;
  }
  let entries = [];
  try {
    entries = parseProcMounts(readFileSyncFn("/proc/mounts", "utf8"));
  } catch {
    entries = [];
  }
  if (canUseCache) {
    cachedProcMounts = { entries, expiresAt: now + PROC_MOUNTS_CACHE_TTL_MS };
  }
  return entries;
}

function detectLinuxInteractiveMount(path, { readFileSyncFn = readFileSync } = {}) {
  const normalizedPath = normalized(path, posixPath);
  if (!normalizedPath) return false;
  if (/^\/run\/user\/[^/]+\/gvfs(?:\/|$)/.test(normalizedPath)) return true;
  for (const root of ["/run/media", "/media", "/net"]) {
    if (within(normalizedPath, root, posixPath)) return true;
  }
  const mounts = getProcMounts({ readFileSyncFn });
  let matched = null;
  for (const entry of mounts) {
    if (!entry.mountPoint) continue;
    if (within(normalizedPath, entry.mountPoint, posixPath)) {
      if (!matched || entry.mountPoint.length > matched.mountPoint.length) {
        matched = entry;
      }
    }
  }
  return Boolean(matched && LINUX_INTERACTIVE_FS_TYPES.has(matched.fsType));
}

function windowsProtectedRoots(homeDirectory, env, cfaState) {
  const builtin = [
    win32Path.join(homeDirectory, "Desktop"),
    win32Path.join(homeDirectory, "Documents"),
    win32Path.join(homeDirectory, "Downloads"),
    win32Path.join(homeDirectory, "Pictures"),
    win32Path.join(homeDirectory, "Videos"),
    win32Path.join(homeDirectory, "Music"),
    win32Path.join(homeDirectory, "Favorites"),
    win32Path.join(homeDirectory, "OneDrive"),
    env?.OneDrive,
    env?.OneDriveConsumer,
    env?.OneDriveCommercial,
  ].filter((root) => String(root || "").trim());
  const custom = Array.isArray(cfaState?.protectedFolders)
    ? cfaState.protectedFolders.filter((root) => String(root || "").trim())
    : [];
  return [...builtin, ...custom];
}

function macosScopeForPath(path, homeDirectory) {
  for (const [relative, , scopeId] of MACOS_TCC_PROTECTED_ROOTS) {
    if (within(path, posixPath.join(homeDirectory, relative), posixPath)) {
      return scopeId;
    }
  }
  const norm = normalized(path, posixPath);
  if (norm === "/Volumes") return "darwin:volumes";
  if (norm.startsWith("/Volumes/")) {
    const rest = norm.slice("/Volumes/".length);
    const volumeName = rest.split("/")[0];
    return volumeName ? `darwin:volumes:${volumeName}` : "darwin:volumes";
  }
  if (within(norm, "/Network", posixPath)) return "darwin:network";
  return null;
}

/**
 * Return a normalized OS protection scope id for a path, or null if the path
 * is not governed by an interactive OS protection domain.
 */
export function osProtectionScopeForPath(path, {
  platformName = currentPlatform(),
  homeDirectory = homedir(),
  env = process.env,
  windowsCfaState = undefined,
  execPath = process.execPath,
  readFileSyncFn = readFileSync,
} = {}) {
  const workspacePath = String(path || "").trim();
  if (!workspacePath) return null;
  const platform = String(platformName || "").toLowerCase();
  if (platform === "darwin") {
    return macosScopeForPath(workspacePath, homeDirectory);
  }
  if (platform === "win32") {
    const norm = normalized(workspacePath, win32Path, { foldCase: true });
    if (norm.startsWith("\\\\")) return "win32:network";
    const cfa = windowsCfaState === undefined
      ? detectWindowsCfaState({ platformName: platform })
      : windowsCfaState;
    if (!cfa?.enabled) return null;
    if (isExecPathAllowedByWindowsCfa(execPath, cfa.allowedApplications)) return null;
    const roots = windowsProtectedRoots(homeDirectory, env, cfa);
    if (roots.some((root) => within(workspacePath, root, win32Path, { foldCase: true }))) {
      return "win32:cfa";
    }
    return null;
  }
  if (platform === "linux") {
    return detectLinuxInteractiveMount(workspacePath, { readFileSyncFn })
      ? "linux:interactive_mount"
      : null;
  }
  return null;
}

function macosReadiness(path, home, fdaGranted) {
  const fdaOnly = isMacosFdaOnlyPath(path, home);
  if (fdaOnly && !fdaGranted) {
    return blocked({
      platform: "darwin",
      code: "MACOS_FDA_REQUIRED",
      summary: `This workspace is in ${fdaOnly[1]}, which requires Full Disk Access on macOS and cannot be granted via a folder prompt.`,
      action: `Enable Full Disk Access for OriginRouter / node in ${MACOS_FDA_SETTINGS_HINT}, then retry.`,
      reasonCategory: "os_denied",
      osSettingsHint: MACOS_FDA_SETTINGS_HINT,
      fdaGranted: false,
    });
  }
  for (const [relative, label, scopeId] of MACOS_TCC_PROTECTED_ROOTS) {
    if (within(path, posixPath.join(home, relative), posixPath)) {
      return authorizationRequired({
        platform: "darwin",
        code: "MACOS_TCC_PROTECTED_WORKSPACE",
        summary: `This workspace is in ${label}, where macOS can show a TCC privacy prompt for node.`,
        action: TARGET_AUTHORIZATION_ACTION,
        reasonCategory: "os_prompt",
        scopeId,
        osSettingsHint: MACOS_FILES_SETTINGS_HINT,
        fdaGranted,
      });
    }
  }
  if (within(path, "/Volumes", posixPath) || within(path, "/Network", posixPath)) {
    return authorizationRequired({
      platform: "darwin",
      code: "MACOS_UNATTENDED_MOUNT_WORKSPACE",
      summary: "This workspace is on a mounted or network location that can require macOS access or credentials.",
      action: "Use a local development workspace, or enroll this mounted location with non-interactive credentials before remote execution.",
      reasonCategory: "os_prompt",
      scopeId: macosScopeForPath(path, home),
      osSettingsHint: MACOS_FILES_SETTINGS_HINT,
      fdaGranted,
    });
  }
  return null;
}

function windowsReadiness(path, home, env, windowsCfaState, execPath) {
  const normalizedPath = normalized(path, win32Path, { foldCase: true });
  if (normalizedPath.startsWith("\\\\")) {
    return authorizationRequired({
      platform: "win32",
      code: "WINDOWS_NETWORK_WORKSPACE",
      summary: "This workspace is on a network share, which can require Windows credentials or become unavailable during a remote run.",
      action: "Use a stable workspace, or configure non-interactive share credentials and authorize it from the target device's management context before remote execution.",
      reasonCategory: "os_prompt",
      scopeId: "win32:network",
    });
  }
  const cfa = windowsCfaState === undefined
    ? detectWindowsCfaState({ platformName: "win32" })
    : windowsCfaState;
  if (!cfa?.enabled || isExecPathAllowedByWindowsCfa(execPath, cfa.allowedApplications)) {
    return null;
  }
  const roots = windowsProtectedRoots(home, env, cfa);
  const matched = roots.find((root) => within(path, root, win32Path, { foldCase: true }));
  if (matched) {
    return authorizationRequired({
      platform: "win32",
      code: "WINDOWS_PROTECTED_OR_SYNCED_WORKSPACE",
      summary: `This workspace is protected by Windows Controlled Folder Access, which can block an unattended node process.`,
      action: `Allow the OriginRouter Node runtime in ${WINDOWS_CFA_SETTINGS_HINT}, then run \`originrouter remote workspace authorize <path>\` on the target device.`,
      reasonCategory: "os_prompt",
      scopeId: "win32:cfa",
      osSettingsHint: WINDOWS_CFA_SETTINGS_HINT,
    });
  }
  return null;
}

function linuxReadiness(path, readFileSyncFn) {
  if (detectLinuxInteractiveMount(path, { readFileSyncFn })) {
    return authorizationRequired({
      platform: "linux",
      code: "LINUX_INTERACTIVE_MOUNT_WORKSPACE",
      summary: "This workspace is on a desktop, removable, or network mount that can require credentials or disappear during an unattended run.",
      action: "Use a stable workspace, or configure non-interactive mount credentials and authorize it from the target device's management context before remote execution.",
      reasonCategory: "os_prompt",
      scopeId: "linux:interactive_mount",
    });
  }
  return null;
}

function accessDeniedReadiness({
  platform,
  workspacePath,
  homeDirectory,
  scopeId,
  osError,
  fdaGranted,
}) {
  if (platform === "darwin") {
    invalidateMacosFullDiskAccessCache();
    if (isMacosFdaOnlyPath(workspacePath, homeDirectory)) {
      return {
        ...blocked({
          platform,
          code: "MACOS_FDA_REQUIRED",
          summary: "Access was denied because macOS requires Full Disk Access for this location.",
          action: `Enable Full Disk Access for OriginRouter / node in ${MACOS_FDA_SETTINGS_HINT}, then retry.`,
          reasonCategory: "os_denied",
          scopeId,
          osSettingsHint: MACOS_FDA_SETTINGS_HINT,
          fdaGranted: false,
        }),
        workspace_path: workspacePath,
        os_error: osError || null,
      };
    }
    if (scopeId) {
      return {
        ...blocked({
          platform,
          code: "MACOS_TCC_DENIED",
          summary: "macOS denied access to this protected folder.",
          action: `Enable access for OriginRouter / node in ${MACOS_FILES_SETTINGS_HINT}, then retry.`,
          reasonCategory: "os_denied",
          scopeId,
          osSettingsHint: MACOS_FILES_SETTINGS_HINT,
          fdaGranted,
        }),
        workspace_path: workspacePath,
        os_error: osError || null,
      };
    }
  }
  if (platform === "win32" && scopeId === "win32:cfa") {
    return {
      ...blocked({
        platform,
        code: "WINDOWS_CFA_DENIED",
        summary: "Windows Controlled Folder Access denied access to this folder.",
        action: `Allow node.exe in ${WINDOWS_CFA_SETTINGS_HINT}, then retry.`,
        reasonCategory: "os_denied",
        scopeId,
        osSettingsHint: WINDOWS_CFA_SETTINGS_HINT,
      }),
      workspace_path: workspacePath,
      os_error: osError || null,
    };
  }
  return {
    ...blocked({
      platform,
      code: "WORKSPACE_ACCESS_UNAVAILABLE",
      summary: "The current OS account cannot read, write, and enter this workspace without additional access.",
      action: "Grant the account access during device setup, or move the workspace to a local directory owned by this account.",
      reasonCategory: "os_denied",
      scopeId,
      fdaGranted,
    }),
    workspace_path: workspacePath,
    os_error: osError || null,
  };
}

/**
 * Determine whether a workspace is safe for a detached, remotely controlled
 * Agent. It does not attempt to obtain OS permission: doing that would itself
 * create exactly the invisible prompt this guard is meant to prevent.
 */
export function assessUnattendedWorkspace(path, {
  platformName = currentPlatform(),
  homeDirectory = homedir(),
  env = process.env,
  checkAccess = true,
  access = accessSync,
  allowProtectedPaths = false,
  fdaGranted = undefined,
  windowsCfaState = undefined,
  execPath = process.execPath,
  readFileSyncFn = readFileSync,
} = {}) {
  const platform = String(platformName || "").toLowerCase();
  const workspacePath = String(path || "").trim();
  const hasFda = platform === "darwin"
    ? (fdaGranted === undefined
      ? detectMacosFullDiskAccess({ platformName: platform, homeDirectory })
      : Boolean(fdaGranted))
    : false;
  if (!workspacePath) {
    return blocked({
      platform,
      code: "WORKSPACE_PATH_REQUIRED",
      summary: "A workspace path is required for unattended execution.",
      action: "Select a local workspace and trust it before starting the Agent.",
      reasonCategory: "os_denied",
      fdaGranted: hasFda,
    });
  }

  const resolvedScopeId = osProtectionScopeForPath(workspacePath, {
    platformName: platform,
    homeDirectory,
    env,
    windowsCfaState,
    execPath,
    readFileSyncFn,
  });

  // FDA-only directories on macOS cannot be bypassed by folder-level grants.
  if (platform === "darwin" && !hasFda && isMacosFdaOnlyPath(workspacePath, homeDirectory)) {
    const fdaBlock = macosReadiness(workspacePath, homeDirectory, false);
    return { ...fdaBlock, workspace_path: workspacePath };
  }

  const bypassProtection = allowProtectedPaths || (platform === "darwin" && hasFda);
  if (!bypassProtection) {
    const platformBlock = platform === "darwin"
      ? macosReadiness(workspacePath, homeDirectory, hasFda)
      : platform === "win32"
        ? windowsReadiness(workspacePath, homeDirectory, env, windowsCfaState, execPath)
        : platform === "linux"
          ? linuxReadiness(workspacePath, readFileSyncFn)
          : null;
    if (platformBlock) {
      return { ...platformBlock, workspace_path: workspacePath };
    }
  }

  if (checkAccess) {
    try {
      access(workspacePath, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
    } catch (error) {
      return accessDeniedReadiness({
        platform,
        workspacePath,
        homeDirectory,
        scopeId: resolvedScopeId,
        osError: error?.code || null,
        fdaGranted: hasFda,
      });
    }
  }
  return {
    ...ready(platform, { scopeId: resolvedScopeId, fdaGranted: hasFda }),
    workspace_path: workspacePath,
  };
}

export function requireUnattendedWorkspace(path, options = {}) {
  const readiness = assessUnattendedWorkspace(path, options);
  if (readiness.remote_eligible) return readiness;
  const error = new Error(`${readiness.summary} ${readiness.action}`);
  error.code = readiness.code;
  error.reasonCategory = readiness.reason_category;
  error.osSettingsHint = readiness.os_settings_hint || null;
  error.readiness = readiness;
  throw error;
}

/**
 * Synchronous preflight kept for backward compatibility with direct unit tests
 * and callers outside the daemon event loop. The daemon authorization route
 * uses `preflightUnattendedWorkspaceAuthorizationAsync` instead.
 */
export function preflightUnattendedWorkspaceAuthorization(path) {
  const workspacePath = String(path || "").trim();
  let temporaryDirectory = "";
  try {
    temporaryDirectory = mkdtempSync(join(workspacePath, ".originrouter-access-"));
    writeFileSync(join(temporaryDirectory, "write-check"), "originrouter preflight\n", {
      encoding: "utf8",
      flag: "wx",
    });
  } catch (cause) {
    const error = new Error(
      "OriginRouter could not create and write a temporary preflight file in this workspace. "
      + "Grant the daemon runtime access on the target device, then try authorization again.",
    );
    error.code = "WORKSPACE_UNATTENDED_PREFLIGHT_FAILED";
    error.cause = cause;
    throw error;
  } finally {
    if (temporaryDirectory) {
      try {
        rmSync(temporaryDirectory, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        // A failed cleanup does not invalidate successful authorization.
      }
    }
  }
}

function buildProbeFailureError({
  osCode,
  message,
  workspacePath,
  platformName,
  homeDirectory,
  env,
  windowsCfaState,
  execPath,
  readFileSyncFn,
}) {
  const platform = String(platformName || "").toLowerCase();
  const isDenied = osCode === "EPERM" || osCode === "EACCES";
  const scopeId = osProtectionScopeForPath(workspacePath, {
    platformName: platform,
    homeDirectory,
    env,
    windowsCfaState,
    execPath,
    readFileSyncFn,
  });
  if (isDenied) {
    const denied = accessDeniedReadiness({
      platform,
      workspacePath,
      homeDirectory,
      scopeId,
      osError: osCode,
      fdaGranted: false,
    });
    const error = new Error(`${denied.summary} ${denied.action}`);
    error.code = denied.code;
    error.reasonCategory = denied.reason_category;
    error.osSettingsHint = denied.os_settings_hint || null;
    error.readiness = denied;
    error.osError = osCode;
    return error;
  }
  if (osCode === "ENOENT") {
    const error = new Error("workspace directory does not exist");
    error.code = "WORKSPACE_NOT_FOUND";
    error.osError = osCode;
    return error;
  }
  if (osCode === "ENOTDIR") {
    const error = new Error("workspace path is not a directory");
    error.code = "WORKSPACE_NOT_DIRECTORY";
    error.osError = osCode;
    return error;
  }
  const error = new Error(
    message
      || "OriginRouter could not create and write a temporary preflight file in this workspace. Grant the daemon runtime access on the target device, then try authorization again.",
  );
  error.code = "WORKSPACE_UNATTENDED_PREFLIGHT_FAILED";
  error.reasonCategory = "os_denied";
  error.osSettingsHint = null;
  error.osError = osCode || null;
  return error;
}

/**
 * Run the permission preflight inside a short-lived child process so a hung
 * macOS TCC prompt can never deadlock the daemon's libuv thread pool.
 */
export function preflightUnattendedWorkspaceAuthorizationAsync(path, {
  timeoutMs = 45_000,
  promptNoticeMs = 1_500,
  onAwaitingPrompt = null,
  probeScriptPath = DEFAULT_PROBE_SCRIPT_PATH,
  execPath = process.execPath,
  platformName = currentPlatform(),
  homeDirectory = homedir(),
  env = process.env,
  windowsCfaState = undefined,
  readFileSyncFn = readFileSync,
} = {}) {
  const workspacePath = String(path || "").trim();
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (noticeTimer) clearTimeout(noticeTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (err) rejectPromise(err);
      else resolvePromise({ ok: true });
    };

    const child = spawn(execPath, [probeScriptPath, workspacePath], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const noticeTimer = promptNoticeMs > 0 && typeof onAwaitingPrompt === "function"
      ? setTimeout(() => {
        if (!settled) {
          try { onAwaitingPrompt(); } catch {}
        }
      }, promptNoticeMs)
      : null;
    noticeTimer?.unref?.();

    const timeoutTimer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      const error = new Error(
        "Timed out waiting for operating system workspace permission approval.",
      );
      error.code = "OS_PROMPT_TIMED_OUT";
      error.reasonCategory = "os_prompt";
      error.osSettingsHint = String(platformName || "").toLowerCase() === "darwin"
        ? MACOS_FILES_SETTINGS_HINT
        : (String(platformName || "").toLowerCase() === "win32" ? WINDOWS_CFA_SETTINGS_HINT : null);
      finish(error);
    }, timeoutMs);
    timeoutTimer?.unref?.();

    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk) => {
      if (stdout.length < 16_384) stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 16_384) stderr += String(chunk);
    });
    child.on("error", (spawnError) => {
      finish(buildProbeFailureError({
        osCode: spawnError?.code || null,
        message: spawnError?.message || "Failed to launch workspace access probe.",
        workspacePath,
        platformName,
        homeDirectory,
        env,
        windowsCfaState,
        execPath,
        readFileSyncFn,
      }));
    });
    child.on("close", (code) => {
      if (settled) return;
      if (code === 0) {
        return finish(null);
      }
      let parsed = null;
      const trimmed = stdout.trim();
      if (trimmed) {
        try {
          parsed = JSON.parse(trimmed.split(/\r?\n/).pop());
        } catch {
          parsed = null;
        }
      }
      finish(buildProbeFailureError({
        osCode: parsed?.code || null,
        message: parsed?.message || stderr.trim() || null,
        workspacePath,
        platformName,
        homeDirectory,
        env,
        windowsCfaState,
        execPath,
        readFileSyncFn,
      }));
    });
  });
}

/**
 * Guard a filesystem request that arrived from another device. Unlike a local
 * authorization flow, this must not access the path at all when it is a
 * location known to surface an interactive OS or mount prompt.
 */
export function requireRemoteWorkspacePathPreflight(path, options = {}) {
  const workspacePath = String(path || "").trim();
  const platform = String(options.platformName || currentPlatform()).toLowerCase();
  if (!workspacePath) {
    const fdaGranted = platform === "darwin"
      ? (options.fdaGranted === undefined
        ? detectMacosFullDiskAccess({
          platformName: platform,
          homeDirectory: options.homeDirectory ?? homedir(),
        })
        : Boolean(options.fdaGranted))
      : false;
    return ready(platform, { fdaGranted });
  }
  const readiness = assessUnattendedWorkspace(workspacePath, {
    ...options,
    checkAccess: false,
    allowProtectedPaths: false,
  });
  if (readiness.remote_eligible) return readiness;
  const error = new Error(`${readiness.summary} ${readiness.action}`);
  error.code = readiness.status === "requires_local_authorization"
    ? "TARGET_WORKSPACE_AUTHORIZATION_REQUIRED"
    : readiness.code;
  error.platformCode = readiness.code;
  error.reasonCategory = readiness.reason_category;
  error.osSettingsHint = readiness.os_settings_hint || null;
  error.readiness = readiness;
  throw error;
}

function subjectMatches(grantedSubject, expectedSubject) {
  const stored = String(grantedSubject || "").trim();
  if (!stored) return false;
  const rawExpected = String(expectedSubject || "").trim();
  const canonicalExpected = canonicalRuntimeSubject(rawExpected);
  return stored === rawExpected || (Boolean(canonicalExpected) && stored === canonicalExpected);
}

export function assessRegisteredWorkspaceForUnattended(record, {
  subject = process.execPath,
  platformName = currentPlatform(),
  homeDirectory = homedir(),
  env = process.env,
  fdaGranted = undefined,
  windowsCfaState = undefined,
  readFileSyncFn = readFileSync,
  scopeGrant = undefined,
  scopeGrants = undefined,
  catalog = undefined,
  deviceId = "",
  ...options
} = {}) {
  const platform = String(platformName || "").toLowerCase();
  const workspacePath = record?.canonical_path || record?.path;
  const hasFda = platform === "darwin"
    ? (fdaGranted === undefined
      ? detectMacosFullDiskAccess({ platformName: platform, homeDirectory })
      : Boolean(fdaGranted))
    : false;
  const scopeId = osProtectionScopeForPath(workspacePath, {
    platformName: platform,
    homeDirectory,
    env,
    windowsCfaState,
    execPath: subject,
    readFileSyncFn,
  });
  const requiresSubjectMatch = platform === "darwin";
  const recordAuthorized = Boolean(
    String(record?.unattended_authorized_at || "").trim()
    && (!requiresSubjectMatch || subjectMatches(record?.unattended_authorization_subject, subject)),
  );
  const resolvedDeviceId = deviceId || record?.device_id || "";
  const matchedScopeGrant = scopeGrant !== undefined
    ? scopeGrant
    : scopeId
      ? (scopeGrants?.get?.(scopeId) ?? catalog?.getOsScopeGrant?.(scopeId, { deviceId: resolvedDeviceId }) ?? null)
      : null;
  const scopeAuthorized = Boolean(
    matchedScopeGrant
    && String(matchedScopeGrant.granted_at || "").trim()
    && (!requiresSubjectMatch || subjectMatches(matchedScopeGrant.subject, subject)),
  );

  return assessUnattendedWorkspace(workspacePath, {
    ...options,
    platformName: platform,
    homeDirectory,
    env,
    fdaGranted: hasFda,
    windowsCfaState,
    execPath: subject,
    readFileSyncFn,
    allowProtectedPaths: hasFda || recordAuthorized || scopeAuthorized,
  });
}
