// Windows equivalent of `chmod 0700` on the state directory.
//
// Why this exists: fs.chmod is very nearly a no-op on Windows (Node can only
// toggle the read-only bit), so every `{ mode: 0o600 }` and `{ mode: 0o700 }`
// in this codebase silently does nothing there. Measured on Windows 11: a file
// written with mode 0o600 reports mode 666.
//
// What protects secrets today is ACL inheritance from the user profile, which
// grants only SYSTEM, Administrators and the owning user -- no `Users`, no
// `Everyone`. That is genuinely adequate for the default location, so this
// module is defence in depth for the cases inheritance does not cover:
// ORIGINROUTER_HOME pointed at a drive root, a shared volume, or any directory
// whose inherited ACL is broader than the profile's.
//
// Approach follows OpenSSH-for-Windows, which solves the same problem for
// private keys: reset inheritance and grant an explicit minimal set, via
// icacls. Chosen over DPAPI / Credential Manager because those would need a
// native module (this project ships none outside node-pty) or a PowerShell
// round trip per read, and the identity file is read on essentially every
// command. Directory-level hardening also means new files inherit the
// restriction for free, which is the same reason 0700 on a directory is what
// really protects POSIX secrets.
//
// Principals are addressed by SID, never by name: this must work on localized
// Windows (the dev box for this fix runs code page 936, where the built-in
// groups have Chinese display names).

import { spawnSync } from "node:child_process";
import { platform } from "node:os";
import { resolve } from "node:path";

const IS_WINDOWS = platform() === "win32";
const ACL_COMMAND_TIMEOUT_MS = 3_000;

// Well-known SIDs. S-1-5-18 = Local System. The current user's own SID is
// resolved at runtime; Administrators is deliberately left out of the grant
// list -- it keeps ownership and can always take access back, so naming it
// buys nothing.
const LOCAL_SYSTEM_SID = "S-1-5-18";
const BUILTIN_ADMINISTRATORS_SID = "S-1-5-32-544";

// A process's user SID never changes during its lifetime, so resolving it
// once avoids spawning `whoami` on every state-dir or hook-settings check.
let cachedCurrentUserSid = null;
const hardenedDirectories = new Map();

function normalizeCacheKey(path) {
  const resolved = resolve(String(path || ""));
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

function runIcacls(args, { spawn = spawnSync, timeoutMs = ACL_COMMAND_TIMEOUT_MS } = {}) {
  const result = spawn("icacls", args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutMs,
  });
  return {
    ok: result.status === 0 && !result.error,
    status: result.status ?? null,
    signal: result.signal || null,
    errorCode: result.error?.code || null,
    output: `${result.stdout || ""}${result.stderr || ""}`,
  };
}

// The token's own SID, via whoami. Cheaper and more reliable than parsing
// icacls output, and locale-independent because /user /nh prints the raw SID.
export function currentUserSid({ spawn = spawnSync, useCache = true } = {}) {
  if (useCache && spawn === spawnSync && cachedCurrentUserSid) {
    return cachedCurrentUserSid;
  }
  const result = spawn("whoami", ["/user", "/nh", "/fo", "csv"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: ACL_COMMAND_TIMEOUT_MS,
  });
  if (result.status !== 0 || result.error) return null;
  const match = String(result.stdout || "").match(/S-1-[0-9-]+/);
  const sid = match?.[0] || null;
  if (sid && useCache && spawn === spawnSync) {
    cachedCurrentUserSid = sid;
  }
  return sid;
}

/**
 * Pure parser for `icacls <path>` output.
 *
 * icacls accepts SIDs as input but always prints *resolved* principal names,
 * and those are localized. Two signals in the output are locale-independent:
 *   - each ACE is "<principal>:(flags)(perm)", so ":(" counts the ACEs;
 *   - an inherited ACE carries the literal "(I)" flag.
 *
 * SACL integrity lines ("Mandatory Label\...") are excluded from DACL ACE
 * counts so they do not make a hardened directory look unrestricted.
 */
export function parseIcaclsListingRestricted(output) {
  const aces = String(output || "")
    .split(/\r?\n/)
    .filter((line) => line.includes(":(") && !/Mandatory Label\\/i.test(line));
  const broadPrincipal = /(?:^|[\s\\])(?:Users|Everyone|Authenticated Users|用户|所有人|经过身份验证的用户|\*?S-1-(?:1-0|5-11|5-32-545)):\(/i;
  if (aces.some((ace) => /\(I\)/.test(ace) || broadPrincipal.test(ace))) return false;
  if (aces.length === 2) return true;
  const adminName = /(?:^|\s)(?:BUILTIN\\)?(?:Administrators|管理员|Administratoren|Administrateurs|Administradores|Администраторы):\(/i;
  return aces.length === 3 && aces.filter((ace) => (
    adminName.test(ace) || ace.includes(BUILTIN_ADMINISTRATORS_SID + ":(")
  )).length === 1;
}

/**
 * True when the path's ACL is limited to the user, SYSTEM and optionally Administrators.
 *
 * Used to skip the (process-spawning) repair on the overwhelmingly common
 * case where the ACL is already correct, so a normal command pays one cheap
 * `icacls` read instead of a rewrite.
 */
export function directoryAclIsRestricted(path, { spawn = spawnSync, isWindows = IS_WINDOWS } = {}) {
  if (!isWindows) return true;
  const listing = runIcacls([path], { spawn });
  if (!listing.ok) return false;
  return parseIcaclsListingRestricted(listing.output);
}

/**
 * Restrict `path` to the current user plus SYSTEM, breaking inheritance.
 *
 * Returns a result object rather than throwing: a state directory that cannot
 * be hardened must still be usable (a network home directory may refuse ACL
 * edits outright), so callers warn and continue. Never widens an ACL.
 */
export function restrictDirectoryToCurrentUser(path, { spawn = spawnSync, isWindows = IS_WINDOWS } = {}) {
  if (!isWindows) return { ok: true, changed: false, reason: "not_windows" };
  const sid = currentUserSid({ spawn, useCache: spawn === spawnSync });
  if (!sid) return { ok: false, changed: false, reason: "sid_unavailable" };
  const listing = runIcacls([path], { spawn });
  if (listing.ok) {
    if (parseIcaclsListingRestricted(listing.output)) {
      return { ok: true, changed: false, reason: "already_restricted", sid };
    }
  } else if (
    listing.errorCode === "ETIMEDOUT"
    || listing.errorCode === "ENOENT"
    || listing.errorCode === "EPERM"
    || listing.status === 5
  ) {
    // If reading the ACL already timed out, icacls is missing, or access is
    // denied, attempting a second icacls rewrite will fail or stall the same
    // way. Bail out immediately instead of doubling the synchronous block.
    return {
      ok: false,
      changed: false,
      reason: listing.errorCode === "ETIMEDOUT" ? "icacls_timeout" : "icacls_failed",
      status: listing.status,
      errorCode: listing.errorCode,
      sid,
    };
  }
  // /inheritance:r drops inherited entries; /grant:r replaces rather than
  // adds. (OI)(CI) makes the grant apply to files and subdirectories created
  // later, which is what gives new secrets the restriction for free.
  const result = runIcacls([
    path,
    "/inheritance:r",
    `/grant:r`, `*${sid}:(OI)(CI)F`,
    `/grant:r`, `*${LOCAL_SYSTEM_SID}:(OI)(CI)F`,
    "/Q",
  ], { spawn });
  if (!result.ok) {
    return {
      ok: false,
      changed: false,
      reason: result.errorCode === "ETIMEDOUT" ? "icacls_timeout" : "icacls_failed",
      status: result.status,
      errorCode: result.errorCode,
      sid,
    };
  }
  return { ok: true, changed: true, reason: "restricted", sid };
}

/**
 * Process-memoized variant of `restrictDirectoryToCurrentUser` for hot paths
 * (state dir access, hook settings writes). Runs at most once per directory
 * path per process — whether it succeeded or failed — so an unreachable or
 * blocked `icacls` can never freeze the daemon's event loop on every read or
 * heartbeat.
 */
export function restrictDirectoryToCurrentUserOnce(path, { force = false, spawn = spawnSync, isWindows = IS_WINDOWS } = {}) {
  if (!isWindows) return { ok: true, changed: false, reason: "not_windows" };
  const key = normalizeCacheKey(path);
  if (!force && hardenedDirectories.has(key)) {
    return hardenedDirectories.get(key);
  }
  const result = restrictDirectoryToCurrentUser(path, { spawn, isWindows });
  hardenedDirectories.set(key, result);
  return result;
}

export function resetWindowsAclCacheForTest() {
  cachedCurrentUserSid = null;
  hardenedDirectories.clear();
}
